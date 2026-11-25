import cytoscape = require('cytoscape');
import dagre = require('cytoscape-dagre');
import type { BenchmarkReport, ConnectionInfo, DesktopBridge, DesktopState, ProjectView } from './protocol';
import type { ContextFile } from '../context/ContextIndex';
import type { MemoryRecord } from '../context/Memory';

declare global { interface Window { codemap: DesktopBridge } }
cytoscape.use(dagre);
type Route = 'graph' | 'context' | 'memory' | 'agents' | 'benchmarks' | 'settings';
let state: DesktopState;
let route: Route = 'graph';
let graph: cytoscape.Core | undefined;
let selected: ContextFile | undefined;
let filter = '', layout = 'dagre', graphMode = 'dependencies';
let showDocs = false;
let contextText = '', queryText = '', lastReceipt: string | undefined;
let contextRoot = '', memoryEditing = false;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const view = $('view');
const number = (value: number) => new Intl.NumberFormat().format(value);
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag); element.className = className;
    if (text !== undefined) { element.textContent = text; } return element;
}
function toast(message: string, isError = false) {
    const container = $('toast');
    container.className = `toast${isError ? ' toast-error' : ''}`;
    container.setAttribute('role', isError ? 'alert' : 'status');
    container.setAttribute('aria-live', isError ? 'assertive' : 'polite');
    container.replaceChildren();

    const textSpan = el('span', 'toast-text', message);
    const closeBtn = el('button', 'toast-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.title = 'Dismiss';
    closeBtn.onclick = () => { if (toastTimer) { clearTimeout(toastTimer); } container.hidden = true; };

    container.append(textSpan, closeBtn);
    container.hidden = false;
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(() => { container.hidden = true; }, isError ? 10000 : 5000);
}
function errorMessage(error: unknown) {
    const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error);
    toast(message, true);
}
function button(text: string, action: () => unknown, className = 'button') {
    const result = el('button', className, text);
    result.type = 'button';
    result.addEventListener('click', () => { try { void Promise.resolve(action()).catch(errorMessage); } catch (error) { errorMessage(error); } });
    return result;
}
async function busy<T>(control: HTMLButtonElement, action: () => Promise<T>): Promise<T> {
    control.disabled = true; control.classList.add('busy');
    try { return await action(); } finally { control.disabled = false; control.classList.remove('busy'); }
}
function icon(name: string) {
    const paths: Record<string, string> = {
        graph: 'M5 5h5v5H5zM16 4h5v5h-5zM15 16h5v5h-5zM4 16h5v5H4zM10 7h6M7 10v6M9 18h6M18 9v7',
        context: 'M4 5h16v14H4zM8 9h8M8 13h5M8 16h3',
        memory: 'M5 4h14v17l-7-4-7 4zM9 8h6M9 11h6',
        agents: 'M8 5h8v6H8zM4 17h5v4H4zM15 17h5v4h-5zM12 11v3M6 17v-3h12v3',
        benchmarks: 'M5 20V11M12 20V4M19 20v-6M3 21h19',
        settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M6 18l2-2M16 8l2-2'
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.4'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', paths[name] ?? paths.graph); svg.append(path); return svg;
}
function checkbox(text: string, checked = true) {
    const label = el('label', 'checkbox-label'); const input = el('input'); input.type = 'checkbox'; input.checked = checked;
    label.append(input, document.createTextNode(text)); return { label, input };
}
function selectControl(options: Array<[string, string]>, value: string) {
    const select = el('select'); options.forEach(([id, name]) => { const option = el('option', '', name); option.value = id; select.append(option); }); select.value = value; return select;
}
function metric(label: string, value: string) { const result = el('div', 'metric'); result.append(el('strong', '', value), el('span', '', label)); return result; }
function setTheme() {
    const theme = state.preferences.theme;
    document.documentElement.dataset.theme = theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
}
async function loadState() {
    const next = await window.codemap.request<DesktopState>({ action: 'state' });
    if (state?.project?.root !== next.project?.root) { selected = undefined; contextText = ''; lastReceipt = undefined; filter = ''; $<HTMLInputElement>('file-filter').value = ''; }
    else if (selected) { selected = next.project?.snapshot.files.find(file => file.path === selected!.path); }
    state = next; setTheme(); render();
}
async function open(recent?: string) {
    const next = await window.codemap.request<DesktopState>({ action: 'open', recent });
    if (next.project?.root !== state.project?.root) { selected = undefined; contextText = ''; lastReceipt = undefined; filter = ''; ($('file-filter') as HTMLInputElement).value = ''; }
    state = next; route = 'graph'; setTheme(); render();
}
function navigate(next: Route) { route = next; memoryEditing = false; render(); }
function renderSidebar() {
    const project = state.project;
    $('project-name').textContent = project?.name ?? 'Open a project'; $('project-location').textContent = project?.root ?? 'Choose a local folder';
    $('project-location').title = project?.root ?? ''; $('project-avatar').textContent = project?.name.slice(0, 1).toUpperCase() ?? '+';
    $('version').textContent = `v${state.version}`;
    const shortcut = $('search-button').querySelector('kbd'); if (shortcut) { shortcut.textContent = state.platform === 'darwin' ? '⌘ K' : 'Ctrl K'; }
    $('file-count').textContent = project ? number(project.snapshot.files.length) : '';
    $('watch-status').textContent = project ? (project.watching ? 'Watching local files' : 'Manual refresh') : 'No project open';
    const nav = $('navigation'); nav.replaceChildren();
    const routes: Array<[Route, string]> = [['graph', 'Project graph'], ['context', 'Context'], ['memory', 'Shared memory'], ['agents', 'Agents'], ['benchmarks', 'Benchmarks']];
    for (const [id, name] of routes) {
        const item = button('', () => navigate(id), `nav-item${route === id ? ' active' : ''}`); item.append(icon(id), document.createTextNode(name));
        if (id === 'memory' && project?.memories.length) { item.append(el('span', 'badge', String(project.memories.length))); }
        item.setAttribute('aria-current', route === id ? 'page' : 'false'); nav.append(item);
    }
    const settings = $('settings-button'); settings.className = `nav-item${route === 'settings' ? ' active' : ''}`; settings.replaceChildren(icon('settings'), document.createTextNode('Settings'));
    renderFiles();
}
function renderFiles() {
    const list = $('file-list'); list.replaceChildren();
    const files = state.project?.snapshot.files.filter(file => file.path.toLowerCase().includes(filter.toLowerCase())) ?? [];
    let folder = '';
    for (const file of files.slice(0, 1500)) {
        const directory = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : 'Project root';
        if (directory !== folder) { list.append(el('div', 'folder-heading', directory)); folder = directory; }
        const row = button('', () => { selected = file; if (route !== 'graph') { navigate('graph'); } else { renderFiles(); renderInspector(); graph?.elements().unselect(); graph?.getElementById(file.path).select(); } }, `file-row${selected?.path === file.path ? ' selected' : ''}`);
        const glyph = el('span', 'file-glyph', file.kind === 'document' ? '≡' : '‹›');
        glyph.title = file.kind === 'document' ? 'Documentation' : 'Source file';
        row.title = file.path; row.append(glyph, el('span', 'file-name', file.path.split('/').pop()!)); list.append(row);
    }
    if (!files.length) { list.append(el('div', 'empty-table', state.project ? 'No matching files' : 'Files appear here')); }
    if (files.length > 1500) { list.append(el('p', 'small muted', 'Showing 1,500 files. Refine the filter.')); }
}
function render() {
    graph?.destroy(); graph = undefined;
    document.body.classList.toggle('darwin', state.platform === 'darwin'); renderSidebar();
    const titles: Record<Route, string> = { graph: 'Project graph', context: 'Project context', memory: 'Shared memory', agents: 'Agent connections', benchmarks: 'Token benchmarks', settings: 'Settings' };
    $('page-title').textContent = titles[route]; $('page-eyebrow').textContent = state.project?.name.toUpperCase() ?? 'WORKSPACE';
    ($('refresh-button') as HTMLButtonElement).disabled = !state.project;
    view.replaceChildren();
    if (!state.project && !['benchmarks', 'settings'].includes(route)) { renderWelcome(); return; }
    if (route === 'graph') { renderGraph(); }
    if (route === 'context') { renderContext(); }
    if (route === 'memory') { renderMemory(); }
    if (route === 'agents') { void renderAgents().catch(errorMessage); }
    if (route === 'benchmarks') { void renderBenchmarks().catch(errorMessage); }
    if (route === 'settings') { renderSettings(); }
}
function renderWelcome() {
    const welcome = el('div', 'welcome'); const logo = el('img'); logo.src = 'icon.svg'; logo.alt = '';
    welcome.append(logo, el('h2', '', 'Your project, connected.'), el('p', '', 'Explore the architecture. Find the right source. Give your agents a shared understanding of the code.'), button('Open project', () => open(), 'button primary'));
    if (state.preferences.recent.length) {
        const recents = el('div', 'recents'); recents.append(el('div', 'eyebrow', 'RECENT PROJECTS'));
        state.preferences.recent.forEach(root => { const row = button('', () => open(root), 'recent-row'); row.append(el('span', '', root.split(/[\\/]/).pop()!), el('span', '', root)); recents.append(row); }); welcome.append(recents);
    }
    view.append(welcome);
}
function graphStyles(): cytoscape.StylesheetJson {
    const color = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const isLight = document.documentElement.dataset.theme === 'light';
    return [{ selector: 'node', style: { 'background-color': color('--node'), 'border-width': 0, shape: 'round-rectangle', width: 116, height: 34,
        label: 'data(label)', color: color('--text'), 'font-size': 10, 'text-valign': 'center', 'text-halign': 'center', 'text-max-width': '100px', 'text-wrap': 'ellipsis', 'overlay-opacity': 0 } },
    { selector: 'edge', style: { width: 1, 'line-color': color('--edge'), 'target-arrow-color': color('--edge'), 'target-arrow-shape': 'triangle', 'arrow-scale': .5, 'curve-style': 'bezier', opacity: isLight ? .75 : .65 } },
    { selector: 'node:selected', style: { 'background-color': color('--accent'), color: '#ffffff', 'border-width': 2, 'border-color': color('--accent-text') } },
    { selector: '.neighbor', style: { 'border-width': 1.5, 'border-color': color('--accent-text') } },
    { selector: '.linked', style: { 'line-color': color('--accent-text'), 'target-arrow-color': color('--accent-text'), opacity: .9, width: 1.5 } }];
}
function renderGraph() {
    const project = state.project!; const workbench = el('div', 'graph-workbench'); const panel = el('section', 'graph-panel');
    const toolbar = el('div', 'graph-toolbar');
    toolbar.append(el('span', '', `${number(project.snapshot.files.filter(file => file.kind === 'source').length)} source files`), el('span', '', `${number(project.snapshot.files.reduce((sum, file) => sum + file.dependencies.length, 0))} imports`), el('span', 'spacer'));
    const docs = checkbox('Docs', showDocs); docs.input.addEventListener('change', () => { showDocs = docs.input.checked; drawGraph(); }); toolbar.append(docs.label);
    const layoutSelect = selectControl([['dagre', 'Directed'], ['cose', 'Force layout'], ['circle', 'Circle']], layout); layoutSelect.setAttribute('aria-label', 'Graph layout');
    layoutSelect.addEventListener('change', () => { layout = layoutSelect.value; drawGraph(); }); toolbar.append(layoutSelect);
    const stage = el('div', 'graph-stage'); stage.id = 'graph-stage'; stage.setAttribute('aria-label', 'Dependency graph. Use the project file list to inspect individual files.'); stage.tabIndex = 0;
    const footer = el('div', 'graph-footer'), modes = el('div', 'segmented');
    for (const [id, label] of [['dependencies', 'Dependencies'], ['complexity', 'Complexity']]) { modes.append(button(label, () => { graphMode = id; render(); }, graphMode === id ? 'active' : '')); }
    const zoomOut = button('−', () => graph?.zoom(graph.zoom() / 1.25), 'icon-button'); zoomOut.setAttribute('aria-label', 'Zoom out'); zoomOut.title = 'Zoom out';
    const zoomIn = button('+', () => graph?.zoom(graph.zoom() * 1.25), 'icon-button'); zoomIn.setAttribute('aria-label', 'Zoom in'); zoomIn.title = 'Zoom in';
    const controls = el('div', 'action-row'); controls.append(zoomOut, zoomIn, button('Fit', () => graph?.fit(undefined, 45), 'button small'), button('Export', () => exportGraph(), 'button small'));
    footer.append(modes, controls); panel.append(toolbar, stage, footer);
    const inspector = el('aside', 'inspector'); inspector.id = 'inspector'; workbench.append(panel, inspector); view.append(workbench);
    drawGraph(); renderInspector();
}
async function exportGraph() { const kind = (document.querySelector<HTMLSelectElement>('#export-kind')?.value ?? 'mermaid') as 'graph' | 'mermaid'; if (await window.codemap.request({ action: 'export', kind })) { toast('Graph exported'); } }
function drawGraph() {
    const stage = $('graph-stage'); if (!stage || !state.project) { return; }
    graph?.destroy(); stage.replaceChildren();
    const all = state.project.snapshot.files.filter(file => (showDocs || file.kind === 'source') && file.path.toLowerCase().includes(filter.toLowerCase()));
    const files = all.slice(0, 700), ids = new Set(files.map(file => file.path));
    if (!files.length) { stage.append(el('div', 'loading-state', 'No indexed files match this view.')); return; }
    const elements: cytoscape.ElementDefinition[] = files.map(file => ({ data: { id: file.path, label: file.path.split('/').pop(), complexity: file.complexity } }));
    elements.push(...files.flatMap(file => file.dependencies.filter(dependency => ids.has(dependency)).map(dependency => ({ data: { id: `${file.path}→${dependency}`, source: file.path, target: dependency } }))));
    graph = cytoscape({ container: stage, elements, style: graphStyles(), minZoom: .1, maxZoom: 2.5, wheelSensitivity: .2,
        layout: { name: layout, rankDir: 'LR', nodeSep: 22, rankSep: 50, padding: 36, animate: false, fit: true } as cytoscape.LayoutOptions });
    if (graphMode === 'complexity') { graph.nodes().forEach(node => { node.style({ height: Math.min(62, 27 + Math.sqrt(node.data('complexity')) * 3), label: `${node.data('label')} · ${node.data('complexity')}` }); }); }
    if (graph.zoom() > 1.25) { graph.zoom(1.25); graph.center(); }
    graph.on('select', 'node', event => { graph?.elements().removeClass('neighbor linked'); event.target.neighborhood('node').addClass('neighbor'); event.target.connectedEdges().addClass('linked'); });
    graph.on('tap', 'node', event => { selected = state.project?.snapshot.files.find(file => file.path === event.target.id()); renderFiles(); renderInspector(); });
    if (selected) { graph.getElementById(selected.path).select(); }
    if (all.length > 700) { const limit = el('div', 'graph-limit', `Showing 700 of ${number(all.length)} files. Refine the file filter to explore a smaller graph.`); stage.parentElement?.append(limit); }
}
let sourceGeneration = 0;
function renderInspector() {
    const inspector = $('inspector'); if (!inspector) { return; } inspector.replaceChildren();
    if (!selected) { const empty = el('div', 'empty-inspector'); empty.append(icon('graph'), el('div', '', 'Inspect a module'), el('p', '', 'Select a node or a project file to see its symbols, imports, and source.')); inspector.append(empty); return; }
    const closeInspector = button('×', () => { selected = undefined; graph?.elements().unselect(); renderInspector(); renderFiles(); }, 'icon-button');
    closeInspector.setAttribute('aria-label', 'Close inspector'); closeInspector.title = 'Close inspector';
    const file = selected, head = el('div', 'inspector-head'); head.append(el('span', 'file-title', file.path.split('/').pop()), el('span', 'spacer'), closeInspector); inspector.append(head, el('div', 'path-label mono', file.path));
    const metrics = el('div', 'metrics'); metrics.append(metric('LINES', number(file.lines)), metric('SYMBOLS', number(file.symbols.length)), metric('COMPLEXITY', String(file.complexity))); inspector.append(metrics);
    inspector.append(button('Use as context', () => { queryText = file.path; navigate('context'); }, 'button small'));
    inspector.append(el('div', 'section-label', `IMPORTS · ${file.dependencies.length}`));
    if (!file.dependencies.length) { inspector.append(el('p', 'small muted', 'No resolved local imports')); }
    file.dependencies.slice(0, 16).forEach(dependency => inspector.append(button(dependency, () => { selected = state.project?.snapshot.files.find(item => item.path === dependency); graph?.elements().unselect(); graph?.getElementById(dependency).select(); renderFiles(); renderInspector(); }, 'link-row mono')));
    inspector.append(el('div', 'section-label', `SYMBOLS · ${file.symbols.length}`));
    file.symbols.slice(0, 30).forEach(symbol => { const row = button('', () => loadSource(file, symbol.start), 'symbol-row'); row.append(el('span', '', symbol.name), el('small', '', String(symbol.start))); inspector.append(row); });
    const toolbar = el('div', 'source-toolbar'); toolbar.append(el('div', 'section-label', 'SOURCE'), button('Copy', () => { const text = $('source-code')?.textContent; if (text) { return copy(text); } }, 'button small')); inspector.append(toolbar);
    const source = el('pre', 'source-code', 'Loading source…'); source.id = 'source-code'; inspector.append(source);
    const paging = el('div', 'action-row'); paging.id = 'source-paging'; inspector.append(paging); void loadSource(file, 1).catch(errorMessage);
}
async function loadSource(file: ContextFile, start: number) {
    const generation = ++sourceGeneration;
    const response = await window.codemap.request<{ text: string; start: number; end: number }>({ action: 'source', path: file.path, start });
    if (generation !== sourceGeneration || selected?.path !== file.path || !$('source-code')) { return; }
    $('source-code').textContent = response.text;
    const paging = $('source-paging'); paging.replaceChildren();
    const prev = button('Previous', () => loadSource(file, Math.max(1, start - 120)), 'button small'); (prev as HTMLButtonElement).disabled = start <= 1;
    const next = button('Next', () => loadSource(file, response.end + 1), 'button small'); next.disabled = response.end >= file.lines;
    paging.append(prev, el('span', 'small muted', `${start}–${response.end} of ${file.lines}`), next);
}
function renderContext() {
    const content = el('div', 'page-content'); content.append(el('p', 'intro', 'Ask several questions at once. CodeMap returns matching memories and current source excerpts in a single retrieval.'));
    const panel = el('div', 'query-panel'); panel.append(el('label', 'form-label', 'QUERY · UP TO SIX QUESTIONS, ONE PER LINE'));
    const query = el('textarea', 'query-input'); query.id = 'context-query'; query.setAttribute('aria-label', 'Context query'); query.placeholder = 'How are sessions stored?\nWhere are permissions checked?'; query.value = queryText; query.addEventListener('input', () => { queryText = query.value; }); panel.append(query);
    const controls = el('div', 'query-controls'), budget = selectControl([['1200', '1,200 est. tokens'], ['3000', '3,000 est. tokens'], ['6000', '6,000 est. tokens'], ['8000', '8,000 est. tokens']], '3000'); budget.setAttribute('aria-label', 'Response budget');
    const evidence = checkbox('Source evidence'), delta = checkbox('Session deltas');
    const run = button('Find context', () => busy(run, async () => {
        const root = state.project!.root;
        const response = await window.codemap.request<{ text: string; root: string }>({ action: 'context', query: query.value, budget: Number(budget.value), evidence: evidence.input.checked, delta: delta.input.checked,
            ack: delta.input.checked && contextRoot === root ? lastReceipt : undefined });
        if (state.project?.root !== root) { return; }
        contextText = response.text; contextRoot = response.root; lastReceipt = undefined;
        try { lastReceipt = JSON.parse(contextText).receipt; } catch { /* Legacy stateless text. */ }
        renderResults();
    }), 'button primary');
    const reset = button('Reset session', async () => { await window.codemap.request({ action: 'resetSession' }); lastReceipt = undefined; contextText = ''; renderResults(); toast('Desktop context receipts reset'); }, 'button subtle small');
    controls.append(budget, evidence.label, delta.label, reset, run); panel.append(controls); content.append(panel);
    const results = el('div'); results.id = 'context-results'; content.append(results); view.append(content); renderResults();
}
function renderResults() {
    const container = $('context-results'); if (!container) { return; } container.replaceChildren();
    if (!contextText) { container.append(el('p', 'benchmark-note', 'No model calls or API keys are needed for retrieval. Returned project content follows your agent provider’s data settings when used by an agent.')); return; }
    let response: { items?: string[]; omitted?: number; unchanged?: number; note?: string; invalidated?: string[] } = {};
    try { response = JSON.parse(contextText); } catch { response.items = [contextText]; }
    const header = el('div', 'result-header'); header.append(el('div', 'result-meta', `${response.items?.length ?? 0} blocks · ~${number(Math.ceil(new TextEncoder().encode(contextText).length / 4))} estimated tokens · ${response.unchanged ?? 0} unchanged · ${response.omitted ?? 0} omitted`));
    const actions = el('div', 'action-row'); actions.append(button('Copy', () => copy(contextText), 'button small'), button('Export', () => window.codemap.request({ action: 'export', kind: 'context' }), 'button small')); header.append(actions); container.append(header);
    if (response.invalidated?.length) { container.append(el('div', 'notice', `Discard older facts from: ${response.invalidated.join(', ')}`)); }
    if (!response.items?.length) { container.append(el('div', 'empty-table', response.unchanged ? 'No new context. Acknowledged blocks are unchanged.' : 'No matching evidence. Try a symbol name or file path.')); }
    response.items?.forEach(text => { const block = el('section', 'result-block'); block.append(el('div', 'block-kind', text.startsWith('Memory ') ? 'Shared memory · agent-authored' : /^.+:\d+-\d+ @/.test(text) ? 'Current source evidence' : 'Project structure'), el('pre', '', text)); container.append(block); });
    if (response.note) { container.append(el('p', 'benchmark-note', response.note)); }
}
function renderMemory() {
    const content = el('div', 'page-content'); content.append(el('p', 'intro', 'Findings, decisions, and handoffs shared across agents. Each memory is linked to source hashes; changed code makes it stale.'));
    const toolbar = el('div', 'row-toolbar'), search = el('input'); search.placeholder = 'Filter memories…'; search.setAttribute('aria-label', 'Filter memories'); toolbar.append(search, button('New memory', () => memoryEditor(), 'button primary')); content.append(toolbar);
    const layout = el('div', 'memory-layout'); layout.id = 'memory-layout'; const list = el('div'); list.id = 'memory-list'; layout.append(list); content.append(layout); view.append(content);
    let offset = 0, generation = 0;
    const update = async () => {
        const current = ++generation;
        const records = await window.codemap.request<Array<MemoryRecord & { freshness: string }>>({ action: 'memoryList', query: search.value, offset });
        if (current !== generation || !document.contains(list)) { return; }
        list.replaceChildren();
        if (!records.length) { list.append(el('div', 'empty-table', search.value ? 'No matching memories.' : 'No memories yet. Save a source-linked finding here or through your agent.')); }
        const table = el('table', 'data-table'); const head = el('thead'); const row = el('tr'); ['Memory', 'Kind', 'Source', 'Author'].forEach(name => row.append(el('th', '', name))); head.append(row); table.append(head); const body = el('tbody');
        records.forEach(record => { const row = el('tr', 'selectable'); const title = el('td'); title.append(el('div', '', record.title), el('div', 'small muted', new Date(record.updated).toLocaleDateString()));
            const kind = el('td'); kind.append(el('span', 'tag', record.kind)); const source = el('td'); source.append(el('span', record.freshness === 'current' ? 'tag accent' : 'tag', record.freshness));
            row.append(title, kind, source, el('td', '', record.author)); row.tabIndex = 0; row.addEventListener('click', () => memoryEditor(record)); row.addEventListener('keydown', event => { if (event.key === 'Enter') { memoryEditor(record); } }); body.append(row); });
        table.append(body); if (records.length) { list.append(table); }
        if (offset || records.length === 20) {
            const paging = el('div', 'form-actions'); const previous = button('Previous', () => { offset = Math.max(0, offset - 20); return update(); }); previous.disabled = offset === 0;
            const next = button('Next', () => { offset += 20; return update(); }); next.disabled = records.length < 20; paging.append(previous, next); list.append(paging);
        }
    };
    search.addEventListener('input', () => { offset = 0; void update().catch(errorMessage); }); void update().catch(errorMessage);
}
function memoryEditor(record?: MemoryRecord & { freshness?: string }) {
    memoryEditing = true;
    const layout = $('memory-layout'); layout.classList.add('editing'); layout.querySelector('.editor-panel')?.remove();
    const closeEditor = button('×', () => { panel.remove(); layout.classList.remove('editing'); memoryEditing = false; }, 'icon-button');
    closeEditor.setAttribute('aria-label', 'Close editor'); closeEditor.title = 'Close editor';
    const panel = el('section', 'editor-panel'), head = el('div', 'editor-head'); head.append(el('h2', '', record ? 'Edit memory' : 'New memory'), closeEditor); panel.append(head);
    if (record?.freshness === 'stale') { panel.append(el('p', 'notice', 'Sources changed. Check the current implementation before saving this finding again.')); }
    const form = el('form');
    const field = (name: string, control: HTMLElement) => { const label = el('label'); label.append(el('span', 'form-label', name), control); form.append(label); };
    const title = el('input'); title.required = true; title.maxLength = 200; title.value = record?.title ?? ''; field('TITLE', title);
    const body = el('textarea'); body.required = true; body.maxLength = 4000; body.value = record?.body ?? ''; field('FINDING / DECISION', body);
    const kind = selectControl([['finding', 'Finding'], ['decision', 'Decision'], ['handoff', 'Handoff']], record?.kind ?? 'finding'); field('KIND', kind);
    const sources = el('div'); sources.append(el('div', 'form-label', 'SOURCE · FILE / START / END'));
    const addSource = (reference?: { path: string; start: number; end: number }) => {
        if (sources.querySelectorAll('.source-ref').length >= 8) { toast('A memory supports up to eight sources'); return; }
        const row = el('div', 'source-ref'); const file = selectControl(state.project!.snapshot.files.map(file => [file.path, file.path]), reference?.path ?? selected?.path ?? state.project!.snapshot.files[0]?.path ?? ''); file.setAttribute('aria-label', 'Memory source file');
        const start = el('input'); start.type = 'number'; start.min = '1'; start.required = true; start.value = String(reference?.start ?? 1); start.setAttribute('aria-label', 'Source start line');
        const end = el('input'); end.type = 'number'; end.min = '1'; end.required = true; end.value = String(reference?.end ?? Math.min(state.project!.snapshot.files.find(item => item.path === file.value)?.lines ?? 1, 20)); end.setAttribute('aria-label', 'Source end line');
        const removeRef = button('×', () => { if (sources.querySelectorAll('.source-ref').length > 1) { row.remove(); } }, 'icon-button');
        removeRef.setAttribute('aria-label', 'Remove source'); removeRef.title = 'Remove source';
        row.append(file, start, end, removeRef); sources.append(row);
    };
    if (record) { record.sources.forEach(addSource); } else { addSource(); } form.append(sources, button('+ Add source', () => addSource(), 'button small'));
    const actions = el('div', 'form-actions');
    if (record) { actions.append(button('Delete', () => {
        const confirmation = el('div', 'danger-confirm', 'Delete this memory? A tombstone will remain in its history. ');
        confirmation.append(button('Cancel', () => confirmation.remove(), 'button small'), button('Delete memory', async () => { await window.codemap.request({ action: 'memoryDelete', id: record.id, revision: record.revision }); memoryEditing = false; await loadState(); toast('Memory deleted'); }, 'button small'));
        panel.append(confirmation);
    }, 'button subtle')); }
    const save = el('button', 'button primary', 'Save memory'); save.type = 'submit'; actions.append(save); form.append(actions);
    form.addEventListener('submit', event => { event.preventDefault(); void busy(save, async () => {
        const refs = Array.from(sources.querySelectorAll('.source-ref')).map(row => ({ path: row.querySelector('select')!.value, start: Number(row.querySelectorAll('input')[0].value), end: Number(row.querySelectorAll('input')[1].value) }));
        await window.codemap.request({ action: 'memoryPut', id: record?.id, revision: record?.revision, input: { title: title.value, body: body.value, kind: kind.value as 'finding' | 'decision' | 'handoff', sources: refs } });
        memoryEditing = false; await loadState(); toast('Source-linked memory saved');
    }).catch(errorMessage); }); panel.append(form); layout.append(panel); title.focus();
}
async function renderAgents() {
    const root = state.project!.root;
    const info = await window.codemap.request<ConnectionInfo>({ action: 'connections' });
    if (route !== 'agents' || root !== state.project?.root) { return; }
    const content = el('div', 'page-content'); const heading = el('div', 'agent-top'); heading.append(el('p', 'intro', 'Connect your agents to this project over local MCP. The installed desktop app also runs as a headless context server, without a separate Node installation.'));
    const test = button('Test local server', () => busy(test, async () => { const result = await window.codemap.request<{ tools: string[]; message: string }>({ action: 'testConnection' }); toast(`${result.tools.length} tools ready. ${result.message}`); test.textContent = 'Server ready'; }), 'button'); heading.append(test); content.append(heading);
    const columns = el('div', 'connection-layout'), panel = el('section', 'connection-panel'), tabs = el('div', 'tab-row');
    const explanation = el('p', 'small muted'), code = el('pre', 'setup-code'), actions = el('div', 'action-row');
    const setTab = (name: string) => {
        tabs.querySelectorAll('button').forEach(item => item.classList.toggle('active', item.textContent === name));
        code.textContent = name === 'JSON config' ? info.json : name === 'Codex TOML' ? info.codex : info.commands[name];
        explanation.textContent = name === 'JSON config' ? 'Merge this entry into your MCP client configuration.' : name === 'Codex TOML' ? 'Add this server entry to your Codex configuration.' : `Run this command in ${state.platform === 'win32' ? 'PowerShell' : 'your terminal'}, then check the agent’s MCP status.`;
    };
    ['Codex', 'Claude Code', 'OpenCode', 'JSON config', 'Codex TOML'].forEach(name => tabs.append(button(name, () => setTab(name), '')));
    actions.append(button('Copy setup', () => copy(code.textContent ?? ''), 'button primary'));
    panel.append(tabs, explanation, code, actions, el('div', 'section-label', 'SUGGESTED AGENT INSTRUCTION'), el('p', 'small muted', info.instructions), button('Copy instruction', () => copy(info.instructions), 'button small'));
    const details = el('aside', 'detail-list');
    for (const [title, text] of [['Project scoped', 'Use a different server name for every project when registering globally.'], ['No cloud index', 'CodeMap reads local files. Content returned to an agent is handled by that agent’s provider.'], ['Current evidence', 'Source hashes invalidate old receipts and stale shared memories.']]) { const item = el('div'); item.append(el('strong', '', title), el('p', '', text)); details.append(item); }
    columns.append(panel, details); content.append(columns); setTab('Codex');
    const sessions = el('section', 'session-list'); sessions.append(el('h2', '', 'Project sessions'), el('p', 'intro', 'Stored receipt sessions are history, not proof that an agent is currently connected.'));
    const table = el('table', 'data-table'), head = el('tr'); ['Agent', 'Receipts', 'Acknowledged', 'Status'].forEach(title => head.append(el('th', '', title))); table.append(head);
    state.project!.sessions.slice(0, 12).forEach(session => { const row = el('tr'); row.append(el('td', '', session.agent), el('td', '', String(session.receipts)), el('td', '', String(session.acknowledged)), el('td', '', session.expired ? 'Expired / reset' : 'Within 24 hours')); table.append(row); });
    sessions.append(table); if (!state.project!.sessions.length) { sessions.append(el('div', 'empty-table', 'No agent sessions have been opened yet.')); } content.append(sessions); view.append(content);
}
async function renderBenchmarks(report?: BenchmarkReport) {
    const data = report ?? await window.codemap.request<BenchmarkReport>({ action: 'report' });
    if (route !== 'benchmarks') { return; } view.replaceChildren();
    const content = el('div', 'page-content'), toolbar = el('div', 'row-toolbar'); toolbar.append(el('p', 'intro', data.label ?? 'CodeMap validation suite · Live agent input/output counters, including memory authoring and verification.'), button('Import report', async () => { const imported = await window.codemap.request<BenchmarkReport | null>({ action: 'report', import: true }); if (imported) { await renderBenchmarks({ ...imported, label: 'Imported benchmark report' }); } }, 'button')); content.append(toolbar);
    const comparisons = data.comparisons.filter(row => row.comparable && row.normalTokens > 0);
    const normal = comparisons.reduce((sum, row) => sum + row.normalTokens, 0), context = comparisons.reduce((sum, row) => sum + row.contextTokens, 0);
    const reduction = normal ? (1 - context / normal) * 100 : 0;
    const metrics = el('div', 'benchmark-metrics'); metrics.append(metric('NORMAL EXPLORATION', number(normal)), metric('CODEMAP WORKFLOW', number(context)), metric('TOTAL TOKEN CHANGE', normal ? `${Math.abs(reduction).toFixed(1)}% ${reduction >= 0 ? 'fewer' : 'more'}` : 'No complete data')); content.append(metrics);
    const table = el('table', 'data-table'), head = el('tr'); ['Task', 'Normal tokens', 'CodeMap tokens', 'Change'].forEach(title => head.append(el('th', '', title))); table.append(head);
    data.comparisons.forEach(comparison => { const row = el('tr'), change = comparison.comparable && comparison.normalTokens > 0 ? (comparison.contextTokens / comparison.normalTokens - 1) * 100 : undefined;
        row.append(el('td', '', comparison.task), el('td', 'mono', comparison.comparable ? number(comparison.normalTokens) : '—'), el('td', 'mono', comparison.comparable ? number(comparison.contextTokens) : '—'), el('td', '', change === undefined ? 'Excluded' : `${change > 0 ? '+' : ''}${change.toFixed(1)}%`)); table.append(row); });
    content.append(table, el('p', 'benchmark-note', normal && reduction > 0 ? 'The comparable runs in this report used fewer total tokens. This is measured task usage, including tool overhead and the shared-memory author.' : 'This report does not establish a token-saving improvement. Smaller response payloads alone do not prove lower task usage.'));
    content.append(el('p', 'benchmark-note', `${data.agent ?? 'Agent not recorded'} · ${data.date ?? 'Date not recorded'} · ${data.model ?? 'Model not recorded'}`), el('p', 'benchmark-note', 'Cached input remains included in token totals. These results cover the named validation tasks, not the currently selected project. Small samples do not establish general savings; excluded runs are never counted as zero-cost successes.'));
    view.append(content);
}
function renderSettings() {
    const content = el('div', 'page-content settings-content'), appearance = el('section', 'settings-section'), row = el('div', 'setting-row'), text = el('div'); text.append(el('h2', '', 'Appearance'), el('p', '', 'A quiet workspace, with deep-purple accents.'));
    const theme = selectControl([['dark', 'Dark'], ['light', 'Light'], ['system', 'System']], state.preferences.theme); theme.setAttribute('aria-label', 'Appearance'); row.append(text, theme); appearance.append(row); content.append(appearance);
    const exclusions = el('section', 'settings-section'); exclusions.append(el('h2', '', 'Project exclusions'), el('p', '', 'Gitignore syntax. Excluded source also makes linked memories unavailable to agents. Defaults already exclude dependencies, build outputs, symlinks, and common credential filenames.'));
    const ignores = el('textarea', 'mono'); ignores.setAttribute('aria-label', 'Project exclusion patterns'); ignores.placeholder = 'private/\ndocs/customers/\n**/credentials.*'; ignores.value = state.project?.ignores ?? ''; ignores.disabled = !state.project; exclusions.append(ignores); content.append(exclusions);
    const privacy = el('section', 'settings-section'); privacy.append(el('h2', '', 'Local data'), el('p', '', 'The index, receipts, and memory history stay in .codemap/ inside your project. Add that folder to .gitignore. Indexing uses no model or API key. Content returned to a connected agent follows its provider’s data settings.'), el('p', '', 'Memory authors are cooperative local labels, not authenticated identities. Expired receipts and memory revisions remain on disk until the project owner removes them.')); content.append(privacy);
    const actions = el('div', 'form-actions'); const save = button('Save settings', () => busy(save, async () => { state = await window.codemap.request<DesktopState>({ action: 'settings', theme: theme.value as 'dark' | 'light' | 'system', ignores: state.project ? ignores.value : undefined }); setTheme(); render(); toast('Settings saved'); }), 'button primary'); actions.append(save); content.append(actions); view.append(content);
}
async function copy(text: string) { await window.codemap.request({ action: 'copy', text }); toast('Copied to clipboard'); }
$('open-project').addEventListener('click', () => { void open().catch(errorMessage); });
$('settings-button').addEventListener('click', () => navigate('settings'));
$('search-button').addEventListener('click', () => { navigate('context'); $('context-query')?.focus(); });
$('refresh-button').addEventListener('click', () => { void busy($('refresh-button') as HTMLButtonElement, loadState).then(() => toast('Project refreshed')).catch(errorMessage); });
$('file-filter').addEventListener('input', event => { filter = (event.target as HTMLInputElement).value; renderFiles(); if (route === 'graph') { drawGraph(); } });
document.addEventListener('keydown', event => {
    const isMeta = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (isMeta && key === 'k') {
        event.preventDefault();
        navigate('context');
        $('context-query')?.focus();
    } else if (isMeta && key === 'o') {
        event.preventDefault();
        void open().catch(errorMessage);
    } else if (event.key === 'Escape') {
        if (memoryEditing) {
            const layout = $('memory-layout');
            layout?.classList.remove('editing');
            layout?.querySelector('.editor-panel')?.remove();
            memoryEditing = false;
        } else if (selected) {
            selected = undefined;
            graph?.elements().unselect();
            renderInspector();
            renderFiles();
        }
    }
});
window.codemap.onChange(change => {
    if (state.project && change.root && change.root !== state.project.root) { void loadState().catch(errorMessage); return; }
    if (route === 'graph' || (route === 'memory' && !memoryEditing) || !state.project) { void loadState().catch(errorMessage); }
    else { $('watch-status').textContent = 'Project changed · Reindex to refresh'; }
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (state?.preferences.theme === 'system') { setTheme(); if (route === 'graph') { graph?.style(graphStyles()); } } });
void loadState().catch(errorMessage);
