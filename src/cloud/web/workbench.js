const { agentSetupPrompt } = require('./agentSetup.cjs');
'use strict';

const byId = id => document.getElementById(id);
const basename = file => file.split('/').at(-1);
const directoryOf = file => file.substring(0, file.lastIndexOf('/'));
let project;
let selected;
const openFiles = new Map();
let currentView;
let currentMap;
let activeSymbol;
let impactRequest = 0;
let files = [];
let directories = [];
const expandedFolders = new Set();
let branches = new Map();
let history = [];
let mapRequest = 0;
let fileRequest = 0;
let filterTimeout;
let noticeTimeout;
let traceFrom;
let traceRequest = 0;

function create(tag, className, text) {
    const element = document.createElement(tag);
    if (className) { element.className = className; }
    if (text !== undefined) { element.textContent = text; }
    return element;
}

function feedback(element, message, tone = 'info') {
    element.dataset.tone = tone;
    if (message) { element.replaceChildren(uiIcon(tone), document.createTextNode(message)); }
    else { element.replaceChildren(); }
}

function announce(message, tone = 'info') {
    const notice = byId('notice');
    const parent = document.querySelector('dialog[open]') || document.body;
    if (notice.parentElement !== parent) { parent.append(notice); }
    if (parent !== document.body) {
        parent.addEventListener('close', () => {
            if (notice.parentElement === parent) { notice.hidden = true; document.body.append(notice); }
        }, { once: true });
    }
    feedback(notice, message, tone);
    notice.hidden = false;
    clearTimeout(noticeTimeout);
    noticeTimeout = setTimeout(() => { notice.hidden = true; }, 3500);
}

async function requestJson(path, query = {}, options = {}) {
    const endpoint = new URL(path, window.location.origin);
    endpoint.search = new URLSearchParams(query).toString();
    let response;
    try { response = await fetch(endpoint, { signal: AbortSignal.timeout(30000), ...options, redirect: 'error' }); }
    catch (error) {
        throw new Error(error.name === 'TimeoutError' ? 'This request took too long. Please try again.' :
            'Connection interrupted. Check your connection and try again.');
    }
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw Object.assign(new Error(data.error ?? 'CodeMap could not complete the request.'), { status: response.status, code: data.code });
    }
    return response.json();
}

async function load(active, resource, query) {
    const headers = active.token ? { Authorization: `Bearer ${active.token}` } : {};
    if (active === project && currentMap?.revision && resource !== 'status' && resource !== 'memory') {
        query = { ...query, revision: currentMap.revision };
    }
    try { return await requestJson(`/workspaces/${active.id}/${resource}`, query, { headers }); }
    catch (error) {
        if (active === project && error.status === 409) {
            byId('stale-index').hidden = false;
            announce(error.message, 'error');
        }
        if (error.status !== 401) { throw error; }
        if (error.code === 'sign_in_required') {
            appSession = { ...appSession, user: undefined };
            applyAccountSession(); profile();
        }
        if (['sign_in_required', 'github_reconnect_required'].includes(error.code)) { throw error; }
        throw Object.assign(new Error(active.github ? appSession.enabled && !appSession.user ? 'Sign in to CodeMap to open this repository.' : 'Check your GitHub connection and repository access.' :
            'Check the workspace ID and access token, then try again.'), { status: 401 });
    }
}

function uiIcon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
}

const { enhanceChoice, syncChoice } = require('./choices.cjs')(uiIcon);
document.querySelectorAll('select:not([size])').forEach(enhanceChoice);

function fileButton(file, className, action, showLocation = true) {
    const button = create('button', className);
    button.type = 'button';
    button.title = file.path;
    button.dataset.language = file.language ?? '';
    if (file.path === selected) { button.setAttribute('aria-current', 'true'); }
    const mark = create('span', 'language-dot');
    mark.textContent = ({ Python: 'Py', JavaScript: 'JS', TypeScript: 'TS', Markdown: 'M↓', Java: 'Ja', 'C#': 'C#', 'C++': 'C++', Shell: 'SH', PowerShell: 'PS', HTML: 'HT', CSS: 'CS', SQL: 'SQL', PHP: 'PHP', Rust: 'Rs', Kotlin: 'Kt', Vue: 'Vue', Svelte: 'Sv', Astro: 'As', Razor: 'Rz' })[file.language] ?? file.language?.slice(0, 2) ?? '<>';
    mark.setAttribute('aria-hidden', 'true');
    const label = create('span', 'file-label');
    label.append(create('strong', '', basename(file.path)));
    if (showLocation) { label.append(create('small', '', directoryOf(file.path) || 'Project root')); }
    button.append(mark, label);
    button.addEventListener('click', action);
    return button;
}

async function loadBranch(path, append = false) {
    const cache = branches;
    const previous = cache.get(path);
    if (previous?.pending) { return previous.pending; }
    if (append && previous?.next === undefined) { return; }
    const active = project;
    if (!active) { return; }
    const language = byId('language').value;
    const pending = (async () => {
        try {
            const map = await load(active, 'map', { folder: path, language, offset: append ? previous.next : 0 });
            const merge = append && map.revision === previous.revision;
            cache.set(path, { ...map, files: merge ? [...previous.files, ...map.files] : map.files,
                directories: merge ? [...previous.directories, ...map.directories] : map.directories });
        } catch (error) {
            cache.set(path, { ...previous, pending: undefined, error: error.message });
        }
        if (cache === branches) { renderFiles(); }
    })();
    cache.set(path, { ...previous, error: undefined, pending });
    renderFiles();
    await pending;
}

function toggleFolder(path) {
    if (expandedFolders.delete(path)) { renderFiles(); return; }
    expandedFolders.add(path);
    if (!branches.has(path)) { void loadBranch(path); }
    else { renderFiles(); }
}

function branchRows(branch, parent = '') {
    const folders = branch.directories.map(directory => {
        const path = directory.path;
        const open = expandedFolders.has(path);
        const item = create('li', 'tree-folder');
        const row = create('button', 'file-row directory-row');
        row.type = 'button';
        row.title = path;
        row.dataset.parent = parent;
        row.dataset.folder = path;
        row.setAttribute('aria-expanded', String(open));
        const arrow = create('span', 'folder-arrow');
        const icon = create('span', 'directory-icon');
        for (const decoration of [arrow, icon]) { decoration.setAttribute('aria-hidden', 'true'); }
        row.append(arrow, icon, create('span', 'directory-name', basename(path)));
        row.addEventListener('click', () => toggleFolder(path));
        item.append(row);
        if (open) {
            const group = create('ul', 'tree-children');
            const child = branches.get(path);
            if (child?.directories) { group.append(...branchRows(child, path)); }
            if (child?.pending || !child) {
                group.append(create('li', 'branch-note', 'Loading…'));
                if (!child) {
                    queueMicrotask(() => {
                        if (expandedFolders.has(path) && !branches.has(path) && currentMap.directories !== undefined) { void loadBranch(path); }
                    });
                }
            } else if (child.error || child.next !== undefined) {
                const entry = create('li', 'branch-note');
                const more = create('button', 'quiet', child.error ? 'Retry folder' : 'Load more');
                more.type = 'button';
                more.title = path + '/';
                if (child.error) { entry.append(create('p', '', child.error)); }
                more.addEventListener('click', async () => {
                    await loadBranch(path, child.next !== undefined);
                    if (document.activeElement === document.body) {
                        [...byId('file-list').querySelectorAll('[data-folder]')].find(button => button.dataset.folder === path)?.focus();
                    }
                });
                entry.append(more);
                group.append(entry);
            }
            item.append(group);
        }
        return item;
    });
    const leaves = branch.files.map(file => {
        const item = create('li');
        const row = fileButton(file, 'file-row', () => void selectTraceTarget(file.path), !!branch.search);
        row.dataset.path = file.path;
        row.dataset.parent = parent;
        item.append(row);
        return item;
    });
    return [...folders, ...leaves];
}

function renderFiles() {
    const list = byId('file-list');
    const focused = list.contains(document.activeElement) ? document.activeElement.title : '';
    const browsing = currentMap.directories !== undefined;
    list.classList.toggle('folder-tree', browsing);
    list.replaceChildren(...branchRows({ directories, files, search: !browsing }));
    if (focused) { [...list.querySelectorAll('button')].find(row => row.title === focused)?.focus({ preventScroll: true }); }
    byId('file-count').textContent = String(currentMap.matches);
    byId('file-count').setAttribute('aria-label', `${currentMap.matches} indexed files`);
    byId('more').hidden = currentMap.next === undefined;
    byId('file-results').hidden = browsing;
    byId('collapse-folders').disabled = !browsing || !expandedFolders.size;
}

async function revealFile() {
    const target = selected;
    if (!target) { return; }
    clearTimeout(filterTimeout);
    const reset = byId('language').value || byId('filter').value || currentMap.directories === undefined;
    byId('filter').value = '';
    byId('language').value = ''; syncChoice(byId('language'));
    syncSearchControl();
    if (reset) { await refreshList({ resetFolders: true }); }
    const active = project;
    const cache = branches;
    const parents = directoryOf(target).split('/').filter(Boolean);
    let parent = '';
    for (const part of [...parents, basename(target)]) {
        const path = parent ? `${parent}/${part}` : part;
        const exists = data => data?.directories?.some(item => item.path === path) || data?.files?.some(item => item.path === path);
        if (parent) {
            while (!exists(cache.get(parent)) && cache.get(parent)?.next !== undefined) {
                await loadBranch(parent, true);
                if (cache !== branches || cache.get(parent)?.error) { return; }
            }
        } else {
            while (!exists({ directories, files }) && currentMap.next !== undefined) {
                const offset = currentMap.next;
                await refreshList({ append: true });
                if (project !== active || cache !== branches || currentMap.next === offset) { return; }
            }
        }
        if (path === target) { break; }
        expandedFolders.add(path);
        if (!cache.has(path) || cache.get(path).pending) { await loadBranch(path); }
        if (cache !== branches || cache.get(path)?.error) { return; }
        parent = path;
    }
    renderFiles();
    const row = [...byId('file-list').querySelectorAll('[data-path]')].find(button => button.dataset.path === target);
    if (row) { row.focus({ preventScroll: true }); row.scrollIntoView({ block: 'nearest' }); }
}

function updateMap(map, append) {
    const revisionChanged = currentMap?.revision !== map.revision;
    currentMap = map;
    if (revisionChanged && !memoryPanel.hidden) { void loadMemory(); }
    files = append ? [...files, ...map.files] : map.files;
    const incoming = map.directories ?? [];
    directories = append ? [...directories, ...incoming] : incoming;
    const languages = byId('language');
    const current = languages.value;
    languages.replaceChildren(new Option('All languages', ''), ...Object.entries(map.counts).map(([name, count]) => new Option(`${name} (${count})`, name)));
    if (Object.hasOwn(map.counts, current)) { languages.value = current; }
    const footer = byId('project-stats');
    footer.textContent = map.total + ' indexed · ' + map.edges + ' imports';
    if (map.coverage) {
        const { unsupported, oversized, unresolved } = map.coverage;
        const details = create('button', 'quiet');
        details.setAttribute('aria-label', 'Index coverage');
        details.title = 'Index coverage';
        details.append(uiIcon('chart'), 'Coverage');
        if (map.unsupportedSources) { project.unsupportedSources = map.unsupportedSources; }
        details.onclick = () => {
            const coverage = byId('coverage-summary');
            coverage.replaceChildren(
                create('p', '', map.total + ' indexed · ' + unsupported + ' unsupported · ' + oversized + ' oversized · ' +
                    (map.skipped - oversized) + ' other skipped'),
                create('p', '', map.importCoverage ? map.importCoverage.unresolvedInternal + ' unresolved relative imports · ' +
                    map.importCoverage.externalBuiltins + ' Node built-ins · ' + map.importCoverage.unclassified + ' unclassified imports' :
                    unresolved + ' unresolved imports (including external)')
            );
            if (map.checkedAt) { coverage.append(create('p', '', 'Index checked ' + new Date(map.checkedAt).toLocaleString())); }
            if (map.revision) { coverage.append(create('p', '', 'Revision ' + map.revision)); }
            const list = byId('unsupported-list');
            list.replaceChildren();
            const paths = project.unsupportedSources ?? [];
            appendPages(list, paths, file => create('li', '', file));
            if (!paths.length) { list.append(create('li', '', 'No additional source filenames to display.')); }
            byId('coverage-details').showModal();
        };
        const actions = create('div', 'coverage-actions');
        actions.append(details);
        footer.append(actions);
        if (project) {
            const setup = create('button', 'quiet');
            setup.setAttribute('aria-label', 'Services and setup');
            setup.title = 'Services and setup';
            setup.append(uiIcon('settings'), 'Setup');
            setup.onclick = () => { accountPage('pilot'); recordRoute('pilot'); };
            actions.append(setup);
        }
    }
    const filtering = !!(byId('filter').value.trim() || current);
    byId('file-message').textContent = map.matches ? '' : (filtering ? 'No files match these filters.' : 'No indexed files here.');
    renderFiles();
}

async function refreshList({ append = false, resetFolders = false } = {}) {
    if (!project) { return; }
    const request = ++mapRequest;
    const query = byId('filter').value.trim();
    const language = byId('language').value;
    const list = byId('file-list');
    const more = byId('more');
    const active = document.activeElement;
    const visiblePaths = active === more ? new Set([...list.querySelectorAll('button')].map(button => button.title)) : undefined;
    const offset = append ? currentMap.next : 0;
    more.disabled = true;
    if (!append) { byId('file-message').textContent = 'Loading files…'; }
    try {
        const filters = query ? { q: query, language, offset } : { folder: '', language, offset };
        const map = await load(project, 'map', filters);
        if (request !== mapRequest) { return; }
        if (append && map.revision !== currentMap.revision) { return refreshList({ resetFolders: true }); }
        const focusMore = visiblePaths && [more, document.body].includes(document.activeElement);
        const focusedRow = document.activeElement === active && list.contains(active) ? active.title : '';
        if (resetFolders || currentMap.revision !== map.revision) { branches = new Map(); }
        updateMap(map, append);
        if (!append && query) { byId('file-scroll').scrollTop = 0; }
        const rows = [...list.querySelectorAll('button')];
        if (focusMore) { rows.find(button => !visiblePaths.has(button.title))?.focus(); }
        else if (focusedRow) { rows.find(button => button.title === focusedRow)?.focus({ preventScroll: true }); }
    } catch (error) {
        if (request === mapRequest) { byId('file-message').textContent = error.message; }
    } finally { if (request === mapRequest) { more.disabled = false; } }
}

function drawEdges() {
    const graph = byId('graph-inner');
    const surface = byId('edges');
    const rectangle = graph.getBoundingClientRect();
    if (!rectangle.width) { return; }
    const ratio = Math.min(window.devicePixelRatio || 1, 8192 / Math.max(rectangle.height, rectangle.width));
    surface.width = rectangle.width * ratio;
    surface.height = rectangle.height * ratio;
    const canvas = surface.getContext('2d');
    if (!canvas) { return; }
    canvas.scale(ratio, ratio);

    canvas.lineWidth = 1.6;
    const focus = byId('center').querySelector('button');
    if (!focus) { return; }
    const palette = getComputedStyle(surface);
    const incoming = palette.getPropertyValue('--incoming'), outgoing = palette.getPropertyValue('--outgoing');
    const connect = (from, to) => {
        canvas.strokeStyle = canvas.fillStyle = from === focus ? outgoing : incoming;
        canvas.setLineDash(from === focus ? [] : [6, 4]);
        const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
        const start = a.right - rectangle.left, end = b.left - rectangle.left - 1;
        const y1 = a.top + a.height / 2 - rectangle.top, y2 = b.top + b.height / 2 - rectangle.top;
        const bend = start + (end - start) / 2;
        canvas.beginPath();
        canvas.moveTo(start, y1);
        canvas.bezierCurveTo(bend, y1, bend, y2, end, y2);
        canvas.stroke();
        canvas.beginPath();
        canvas.moveTo(end, y2);
        canvas.lineTo(end - 5, y2 - 3);
        canvas.lineTo(end - 5, y2 + 3);
        canvas.fill();
    };
    byId('incoming').querySelectorAll('.graph-node').forEach(node => connect(node, focus));
    byId('outgoing').querySelectorAll('.graph-node').forEach(node => connect(focus, node));
}

function renderLane(id, nodes, total) {
    const lane = byId(id);
    const show = (amount) => {
        lane.replaceChildren(...nodes.slice(0, amount).map(file => fileButton(file, 'graph-node', () => void selectTraceTarget(file.path))));
        if (!nodes.length) { lane.append(create('p', 'empty-node', 'None in this project')); }
        if (amount < nodes.length) {
            const button = create('button', 'quiet', `Show more · ${nodes.length - amount} left`);
            button.type = 'button';
            button.addEventListener('click', () => { show(amount + 80); lane.children[amount]?.focus(); });
            lane.append(button);
        } else if (total > nodes.length) {
            lane.append(create('p', 'empty-node', `Showing ${nodes.length} of ${total} connections`));
        }
        requestAnimationFrame(drawEdges);
    };
    show(8);
}

function renderTabs(ensureVisible = false) {
    const list = byId('open-files');
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.tabAction : undefined;
    list.hidden = !openFiles.size;
    list.replaceChildren(...[...openFiles.keys()].map(path => {
        const item = create('li', path === selected ? 'editor-tab active' : 'editor-tab');
        const tab = create('button', '', basename(path));
        tab.type = 'button';
        tab.title = path;
        tab.dataset.tabAction = `open:${path}`;
        tab.setAttribute('aria-label', `Open ${path}`);
        tab.setAttribute('aria-pressed', String(path === selected));
        tab.addEventListener('click', () => { if (path !== selected) { void choose(path); } });
        const close = create('button');
        close.append(uiIcon('close'));
        close.type = 'button';
        close.dataset.tabAction = `close:${path}`;
        close.setAttribute('aria-label', `Close ${path}`);
        close.addEventListener('click', () => void closeTab(path));
        close.title = 'Close ' + basename(path);
        if (openFiles.size === 1 && currentView) {
            item.append(create('span', 'tab-caption', (currentView.file.language || 'Source') + ' · ' + currentView.lines + (currentView.lines === 1 ? ' line' : ' lines')));
        }
        item.append(tab, close);
        return item;
    }));
    const active = list.querySelector('[aria-pressed=true]');
    const target = [...list.querySelectorAll('button')].find(button => button.dataset.tabAction === focused);
    if (focused) { (target ?? active ?? byId('filter')).focus({ preventScroll: true }); }
    if (ensureVisible && active) {
        const strip = list.getBoundingClientRect();
        const tab = active.parentElement.getBoundingClientRect();
        if (tab.left < strip.left) { list.scrollLeft += tab.left - strip.left; }
        else if (tab.right > strip.right) { list.scrollLeft += tab.right - strip.right; }
    }
}

async function closeTab(path) {
    const paths = [...openFiles.keys()];
    const index = paths.indexOf(path);
    const active = path === selected;
    openFiles.delete(path);
    history = history.filter(file => file !== path);
    if (active) { clearSelection(); }
    renderTabs();
    if (!active) { return; }
    const next = paths[index + 1] ?? paths[index - 1];
    if (next && await choose(next, undefined, false) && document.activeElement === byId('filter')) {
        byId('open-files').querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    }
}

function renderSource(view, position) {
    const source = byId('source');
    const gutter = create('span', 'line-gutter');
    gutter.setAttribute('aria-hidden', 'true');
    const code = create('code');
    const numbers = [];
    const lines = [];
    const entries = view.source.split('\n');
    for (const [index, text] of entries.entries()) {
        const line = text.match(/^(\d+): (.*)$/);
        if (!line && index === 0 && text.startsWith(`${view.file.path}:`)) { continue; }
        numbers.push(line?.[1] ?? '');
        lines.push(line ? line[2] : text);
    }
    gutter.textContent = numbers.join('\n');
    const content = lines.join('\n');
    const tokens = typeof CodeMapSyntax === 'function' ? CodeMapSyntax(content, view.file) : [content];
    const append = (container, token) => {
        if (typeof token === 'string') { container.append(document.createTextNode(token)); }
        else if (Array.isArray(token)) { token.forEach(part => append(container, part)); }
        else {
            const span = create('span', 'token');
            span.classList.add(token.type);
            append(span, token.content);
            container.append(span);
        }
    };
    append(code, tokens);
    source.replaceChildren(gutter, code);
    source.scrollTop = position?.top ?? 0;
    source.scrollLeft = position?.left ?? 0;
}

function appendPages(host, items, render) {
    let offset = 0;
    function more() {
        const page = items.slice(offset, offset + 80);
        offset += page.length;
        host.append(...page.map(render));
        if (offset < items.length) {
            const button = create('button', 'quiet', 'Show more · ' + (items.length - offset) + ' left');
            button.onclick = () => { button.remove(); more(); };
            host.append(button);
        }
    }
    more();
}

function renderView(view, position) {
    currentView = view;
    recentFiles.delete(view.file.path);
    recentFiles.set(view.file.path, { file: view.file, line: view.start });
    if (recentFiles.size > 30) { recentFiles.delete(recentFiles.keys().next().value); }
    fileInfo(view);
    selected = view.file.path;
    network.select(selected, true);
    byId('selection-bar').hidden = graphType !== 'network';
    byId('selection-name').textContent = selected;
    byId('selection-name').title = selected;
    byId('selection-counts').replaceChildren(
        create('span', 'outgoing-count', `Imports ${view.counts.outgoing}`), ' · ',
        create('span', 'incoming-count', `Imported by ${view.counts.incoming}`)
    );
    for (const row of byId('file-list').querySelectorAll('[data-path]')) {
        if (row.dataset.path === selected) { row.setAttribute('aria-current', 'true'); }
        else { row.removeAttribute('aria-current'); }
    }
    byId('file-location').disabled = false;
    byId('trace-imports').disabled = false;
    byId('center').replaceChildren(fileButton(view.file, 'graph-node', () => {
        setExpanded(false);
        setPane('inspector');
        inspect(byId('code-tab'));
        byId('source').focus({ preventScroll: true });
    }));
    renderLane('incoming', view.incoming, view.counts.incoming);
    renderLane('outgoing', view.outgoing, view.counts.outgoing);
    byId('incoming-label').textContent = `Imported by · ${view.counts.incoming}`;
    byId('outgoing-label').textContent = `Imports · ${view.counts.outgoing}`;
    byId('diagram-description').textContent = 'Select a connected file to follow the next import.';
    byId('revision').textContent = view.revision ? `Index ${view.revision.slice(0, 8)}` : '';
    byId('file-language').textContent = view.file.language ?? '';
    byId('file-name').textContent = basename(selected);
    inspector.dataset.language = view.file.language ?? '';
    byId('file-path').textContent = selected;
    byId('copy-path').disabled = false;
    byId('handoff-open').disabled = false;
    byId('impact-scope').textContent = !project ? 'Explore direct importers in Imports. Connect a repository to check change impact.' :
        view.file.language === 'Markdown' ? 'Impact reports are unavailable for Markdown.' :
        'Review possible dependents and test candidates. Static analysis can miss runtime behavior.';
    byId('impact').hidden = !project || view.file.language === 'Markdown';
    byId('impact').disabled = false;
    byId('impact').textContent = activeSymbol ? 'Check symbol impact' : 'Check change impact';
    renderTabs(true);
    renderSource(view, position);
    byId('line-range').textContent = `${view.start}–${view.end} of ${view.lines}`;
    byId('previous-lines').disabled = view.start <= 1;
    byId('next-lines').disabled = view.end >= view.lines;
    byId('back').disabled = !history.length;
    const declarations = byId('symbols');
    declarations.replaceChildren();
    appendPages(declarations, view.declarations, symbol => {
        const action = create('button', 'quiet symbol');
        action.type = 'button';
        action.append(create('span', '', symbol.name), create('small', '', `L${symbol.start}`));
        action.addEventListener('click', () => void choose(view.file.path, symbol.start, false, symbol));
        return action;
    });
    if (!view.declarations.length) { declarations.append(create('p', '', 'No declarations indexed.')); }
}

function dismissTrace() {
    traceFrom = undefined;
    traceRequest++;
    byId('trace-panel').hidden = true;
    byId('trace-steps').replaceChildren();
}

async function selectTraceTarget(file) {
    if (!project) { return; }
    if (!traceFrom) {
        if (graphType !== 'dependencies' && graphType !== 'network') { showGraph('dependencies'); }
        return choose(file);
    }
    setExpanded(false);
    setPane('diagram');
    byId('trace-status').focus();
    const from = traceFrom;
    if (from === file) {
        byId('trace-status').textContent = 'Choose a different destination file.';
        return;
    }
    traceFrom = undefined;
    recordActivity('Import traces', basename(from) + ' → ' + basename(file));
    const request = ++traceRequest;
    const status = byId('trace-status');
    status.textContent = `Tracing imports from ${basename(from)} to ${basename(file)}…`;
    try {
        const result = await load(project, 'trace', { from, to: file });
        if (request !== traceRequest) { return; }
        if (!result.steps) {
            status.textContent = `No import path from ${basename(from)} to ${basename(file)} within ${result.maxHops} steps.`;
            return;
        }
        const hops = result.steps.length - 1;
        status.textContent = `Shortest path · ${hops} ${hops === 1 ? 'import' : 'imports'}`;
        byId('trace-steps').replaceChildren(...result.steps.map(step => {
            const row = create('li');
            const button = create('button', 'quiet', step.line ? `${step.path}:${step.line}` : step.path);
            button.type = 'button';
            button.addEventListener('click', () => void choose(step.path, step.line));
            row.append(button);
            return row;
        }));
    } catch (error) {
        if (request === traceRequest) { status.textContent = error.message; announce(error.message, 'error'); }
    }
}

async function choose(file, line, remember = true, symbol, paging) {
    if (!project) { return false; }
    const source = byId('source');
    if (selected && openFiles.has(selected)) {
        openFiles.set(selected, { ...openFiles.get(selected), start: currentView.start, top: source.scrollTop, left: source.scrollLeft });
    }
    const saved = openFiles.get(file);
    line ??= saved?.start ?? 1;
    const request = ++fileRequest;
    byId('diagram-description').textContent = `Loading ${basename(file)}…`;
    byId('source').setAttribute('aria-busy', 'true');
    byId('source-feedback').hidden = false;
    byId('source-message').textContent = `Loading ${file}…`;
    byId('source-retry').hidden = true;
    byId('source-auth').hidden = true;
    byId('source-retry').onclick = () => void choose(file, line, remember, symbol, paging);
    try {
        const view = await load(project, 'file', { path: file, line });
        if (request !== fileRequest) { return false; }
        if (remember && selected && selected !== file) { history.push(selected); }
        activeSymbol = ['TypeScript', 'JavaScript'].includes(view.file.language) &&
            ['FunctionDeclaration', 'MethodDeclaration', 'ClassDeclaration', 'InterfaceDeclaration', 'GetAccessor', 'SetAccessor', 'variable'].includes(symbol?.kind) ? symbol : undefined;
        impactRequest++;
        byId('impact-report').hidden = true;
        const position = saved?.start === view.start && !symbol ? saved : undefined;
        const pages = [...(saved?.pages ?? [])];
        if (paging === 'next') { pages.push(saved.start); }
        else if (paging === 'previous') { pages.pop(); }
        else if (line !== saved?.start) { pages.length = 0; }
        openFiles.set(file, { pages, start: view.start, top: position?.top ?? 0, left: position?.left ?? 0 });
        if (remember && file !== selected) { recordActivity('File opens', file); }
        renderView(view, position);
        byId('source-feedback').hidden = true;
        if (remember && byId('workspace').dataset.pane === 'files') { setPane('inspector'); inspect(byId('code-tab')); }
        if (remember) { recordRoute(); }
        if (symbol) { setPane('inspector'); inspect(byId('code-tab')); source.focus({ preventScroll: true }); }
        return true;
    } catch (error) {
        if (request === fileRequest) {
            byId('diagram-description').textContent = error.message;
            byId('source-message').textContent = `Could not load ${file}. ${error.message}${selected ? ' The previous file is still shown below.' : ''}`;
            byId('source-retry').hidden = false;
            const auth = byId('source-auth');
            auth.hidden = !['sign_in_required', 'github_reconnect_required'].includes(error.code);
            if (!auth.hidden) {
                auth.textContent = error.code === 'sign_in_required' ? 'Sign in to CodeMap' : 'Reconnect GitHub';
                auth.href = error.code === 'sign_in_required' ? accountSignInPath() : githubSignInPath();
            }
            announce(error.message, 'error');
            if (error.status === 404 && !selected && currentMap.entry && currentMap.entry !== file) {
                const opened = await choose(currentMap.entry, 1, false);
                if (opened && account.hidden && !byId('workspace').hidden) { recordRoute(undefined, true); }
                return opened;
            }
        }
        return false;
    } finally { if (request === fileRequest) { source.setAttribute('aria-busy', 'false'); } }
}

function clearSelection() {
    byId('selection-bar').hidden = true;
    byId('source-feedback').hidden = true;
    network.select(undefined);
    selected = undefined;
    currentView = undefined;
    activeSymbol = undefined;
    impactRequest++;
    fileRequest++;
    for (const row of byId('file-list').querySelectorAll('[aria-current]')) { row.removeAttribute('aria-current'); }
    byId('file-location').disabled = true;
    byId('trace-imports').disabled = true;
    byId('back').disabled = true;
    byId('copy-path').disabled = true;
    byId('handoff-open').disabled = true;
    byId('impact-scope').textContent = '';
    byId('impact').hidden = true;
    byId('impact-report').hidden = true;
    byId('previous-lines').disabled = true;
    byId('next-lines').disabled = true;
    byId('file-name').textContent = 'Select a file';
    inspector.removeAttribute('data-language');
    for (const id of ['center', 'incoming', 'outgoing', 'file-path', 'file-language', 'symbols', 'source', 'file-summary', 'links-panel', 'line-range', 'revision']) { byId(id).replaceChildren(); }
    byId('incoming-label').textContent = 'Imported by';
    byId('outgoing-label').textContent = 'Imports';
    byId('diagram-description').textContent = 'Select a file to follow its imports.';
    requestAnimationFrame(drawEdges);
}

byId('switch-project').onclick = () => byId('dashboard').click();
byId('agent-access').onclick = () => document.querySelector('#sidebar [data-page="connections"]').click();
function showProject(active, map, preferred) {
    handoff.close();
    toggleInspector(true);
    byId('repo-title').textContent = active.name ?? active.id;
    byId('switch-project').title = byId('repo-title').textContent + ' · Open repository dashboard';
    byId('repo-mode').textContent = active.github ? 'GitHub' : 'Workspace';
    byId('stale-index').hidden = true;
    network.reset();
    setExpanded(false);
    setZoom(100);
    setPane('diagram');
    recentFiles.clear();
    project = active;
    memoryRequest++;
    memoryQuery = byId('agent-memory-query').value = '';
    memoryNotes.replaceChildren();
    memoryMore.hidden = true;
    showWorkbench();
    if (active.github) { rememberWorkspace(active.id); }
    history = [];
    openFiles.clear();
    dismissTrace();
    clearSelection();
    renderTabs();
    expandedFolders.clear();
    branches = new Map();
    mapRequest++;
    clearTimeout(filterTimeout);
    byId('project-name').textContent = active.name ?? active.id;
    byId('project-name').title = byId('project-name').textContent;
    byId('mobile-title').textContent = byId('project-name').textContent;
    byId('filter').value = '';
    syncSearchControl();
    byId('language').value = ''; syncChoice(byId('language'));
    byId('file-scroll').scrollTop = 0;
    byId('more').disabled = false;
    byId('diagram-description').textContent = map.entry ? 'Select a file to follow its imports.' : 'This workspace has no indexed files.';
    inspect(byId('code-tab'));
    updateMap(map, false);
    showGraph(byId('default-graph').value);
    if (map.entry) { void choose(preferred || map.entry, 1, false); }
}

async function copy(value, fallback) {
    try { await navigator.clipboard.writeText(value); announce('Copied to clipboard.', 'success'); }
    catch {
        fallback?.select();
        announce(fallback ? 'Select and copy the highlighted value.' : 'Copy the path from the file details.');
    }
}

const connection = byId('connect-dialog');
let connectAttempt = 0;
let githubView = 0;
let githubEnabled = false;
let repositories = [];
const locationUrl = new URL(window.location.href);
const githubResult = locationUrl.searchParams.get('github');
const workspaceIdPattern = /^(?:gh-\d{1,16}-\d{1,16}|ghp-[a-f0-9]{40})$/;
let githubLogin;
let githubConnectedLogin;
let githubNeedsReconnect = false;
let appSession = { enabled: false };
function profileKey() { return appSession.user ? JSON.stringify([appSession.user.issuer, appSession.user.sub]) : githubLogin || 'guest'; }
function accountSignInPath() {
    const url = new URL(location.href);
    url.searchParams.delete('auth'); url.searchParams.delete('github'); url.searchParams.delete('signed_out');
    if (!url.searchParams.has('repo') && !url.searchParams.has('workspace')) { url.searchParams.set('view', 'dashboard'); }
    return '/auth/sign-in?returnTo=' + encodeURIComponent('/' + url.search);
}
function githubSignInPath() {
    const repo = new URLSearchParams(location.search).get('repo');
    return '/github/ui/sign-in' + (repo && workspaceIdPattern.test(repo) ? '?repo=' + encodeURIComponent(repo) : '');
}
function updateWelcome() {
    const steps = byId('signin-steps');
    const started = !!byId('dashboard-repos').children.length;
    byId('web-home').classList.toggle('has-repos', started);
    const add = byId('home-repositories');
    if (started) {
        const bar = mobile.matches ? byId('mobile-connect').parentElement : projectBar;
        if (add.parentElement !== bar) { bar.append(add); }
    } else if (!add.closest('.home-actions')) { byId('home-sign-in').after(add); }
    byId('github-identity').hidden = !githubLogin || !appSession.enabled;
    byId('github-identity').querySelector('span').textContent = githubLogin ? '@' + githubLogin : '';
    const active = !appSession.user ? 0 : !githubLogin ? 1 : 2;
    steps.hidden = !appSession.enabled || !githubEnabled || started;
    for (const [index, item] of [...steps.children].entries()) {
        item.classList.toggle('complete', index < active);
        if (index === active) { item.setAttribute('aria-current', 'step'); } else { item.removeAttribute('aria-current'); }
        item.querySelector('.step-marker').textContent = index < active ? '✓' : String(index + 1);
    }
    byId('home-title').textContent = !appSession.enabled || started ? (mobile.matches ? 'Projects' : 'Dashboard') :
        !appSession.user ? 'Welcome to CodeMap' : !githubLogin ? githubEnabled ? 'Connect your GitHub account' : 'Open your workspace' : 'Open your first repository';
}
function applyAccountSession() {
    const user = appSession.user;
    byId('account-access').hidden = !appSession.enabled;
    const hasNetGarageAccount = appSession.enabled && user?.issuer === 'https://auth.netgarage.in/api/oidc';
    byId('account-type').textContent = hasNetGarageAccount ? 'NetGarage account' : appSession.enabled ? 'CodeMap account' : 'Local workspace';
    for (const id of ['profile-account', 'account-user', 'eyebrow']) {
        const link = byId(id);
        if (hasNetGarageAccount) {
            link.href = 'https://auth.netgarage.in/';
            link.title = 'Manage NetGarage account (opens in a new tab)';
        } else {
            link.removeAttribute('href');
            link.removeAttribute('title');
        }
    }
    byId('settings-organizations').hidden = !hasNetGarageAccount;
    byId('home-create-organization').hidden = !hasNetGarageAccount;
    if (hasNetGarageAccount) {
        const createOrganization = 'https://auth.netgarage.in/companies?from=codemap';
        byId('home-create-organization').href = createOrganization;
        byId('settings-create-organization').href = createOrganization;
    }
    if (!appSession.enabled) { return; }
    const signIn = accountSignInPath();
    byId('account-user').hidden = !user;
    byId('account-user').textContent = user?.name || '';
    byId('profile-provider').hidden = !!user;
    byId('github-account-required').hidden = !!user;
    byId('github-sign-in').href = user ? githubSignInPath() : signIn;
    byId('github-sign-in').textContent = user ? githubNeedsReconnect ? 'Reconnect GitHub' : 'Connect GitHub' : 'Sign in';
    byId('home-sign-in').href = user ? githubSignInPath() : signIn;
    byId('home-sign-in').textContent = user ? githubNeedsReconnect ? 'Reconnect GitHub' : 'Connect GitHub' : 'Sign in';
    byId('home-sign-in').hidden = !!user && (!!githubLogin || !githubEnabled);
    byId('home-repositories').hidden = !user || githubEnabled && !githubLogin;
    byId('connect-label').textContent = !user ? 'Sign in' : !githubLogin && githubEnabled ? githubNeedsReconnect ? 'Reconnect GitHub' : 'Connect GitHub' : githubEnabled ? 'Repositories' : 'Connect workspace';
    byId('connect').title = byId('connect-label').textContent;
    byId('mobile-connect').setAttribute('aria-label', byId('connect-label').textContent);
    const icon = !user ? '#i-user' : !githubLogin && githubEnabled ? '#i-github' : '#i-plus';
    for (const id of ['connect', 'mobile-connect']) { byId(id).querySelector('use').setAttribute('href', icon); }
    byId('eyebrow').textContent = user ? user.name : 'CodeMap';
    if (!user) { byId('home-intro').textContent = 'Sign in to CodeMap, then connect GitHub to choose your repositories.'; }
    else if (!githubLogin) { byId('home-intro').textContent = githubEnabled ? 'Your CodeMap account is ready. Connect GitHub to choose the repositories you can access.' : 'You’re signed in. Connect a workspace using the credentials from your administrator.'; }
    if (new URLSearchParams(location.search).get('auth') === 'error') { byId('home-status').textContent = 'Sign in did not finish. Please try again.'; }
    profile();
    updateWelcome();
}
// Clear already-rendered private content in other CodeMap tabs after local logout.
const logoutChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('codemap-account') : undefined;
let leavingAccount = false;
function leaveAccount() {
    if (leavingAccount) { return; }
    leavingAccount = true;
    githubView++;
    for (const dialog of document.querySelectorAll('dialog[open]')) { dialog.close(); }
    const message = create('p', '', 'Signed out. Returning to CodeMap…');
    message.setAttribute('role', 'status');
    message.id = 'signed-out-message';
    document.body.classList.add('signed-out');
    document.body.append(message);
    location.replace('/?view=dashboard');
}
if (logoutChannel) { logoutChannel.onmessage = event => { if (event.data === 'signed-out') { leaveAccount(); } }; }
window.addEventListener('storage', event => { if (event.key === 'codemap.account-signed-out' && event.newValue) { leaveAccount(); } });
async function signOutAccount(event) {
    const button = event.currentTarget;
    button.disabled = true;
    try {
        await requestJson('/auth/sign-out', {}, { method: 'POST' });
        logoutChannel?.postMessage('signed-out');
        try { localStorage.setItem('codemap.account-signed-out', String(Date.now())); } catch { /* BroadcastChannel also works without storage. */ }
        // A full navigation drops source, workspace tokens and all account-specific browser state in this tab.
        leaveAccount();
    } catch (error) { announce(error.message, 'error'); button.disabled = false; }
}
byId('profile-signout').addEventListener('click', signOutAccount);

function showHome() {
    byId('web-home').hidden = false;
    byId('workspace').hidden = true;
    byId('workspace-name').hidden = true;
    closePage();
    byId('agent-access').hidden = true;
    byId('agents').hidden = true;
}

function showWorkbench() {
    byId('web-home').hidden = true;
    byId('workspace').hidden = false;
    byId('workspace-name').hidden = false;
    byId('refresh').hidden = false;
    byId('agent-access').hidden = false;
    byId('agents').hidden = project.github === true;
    closePage();
}

function closeProject() {
    activityLog.length = 0;
    project = undefined;
    currentMap = undefined;
    mapRequest++;
    clearTimeout(filterTimeout);
    branches = new Map();
    recentFiles.clear();
    history = [];
    openFiles.clear();
    network.reset();
    views.reset();
    dismissTrace();
    clearSelection();
    renderTabs();
    showHome();
}

function recordRoute(page, replace = false) {
    const url = new URL('/', location.origin);
    const query = url.searchParams;
    if (byId('workspace').hidden) { query.set('view', 'dashboard'); }
    else {
        if (project?.github) { query.set('repo', project.id); }
        else if (project) { query.set('workspace', project.id); }
        if (graphType) { query.set('graph', graphType); }
        if (selected) { query.set('file', selected); }
        const panel = byId('workspace').dataset.pane || 'diagram';
        if (!memoryPanel.hidden && (wide.matches || panel === 'inspector')) { query.set('panel', 'memory'); }
        else if (!wide.matches) { query.set('panel', panel); }
    }
    if (page) { query.set('page', page); }
    if (url.href !== location.href) { window.history[replace ? 'replaceState' : 'pushState'](null, '', url); }
}

let navigation = 0;
async function restoreRoute() {
    const generation = ++navigation;
    const query = new URL(location.href).searchParams;
    const repo = query.get('repo');
    const manual = query.get('workspace');
    const view = query.get('view');
    connectAttempt++;
    fileRequest++;
    mapRequest++;
    dismissTrace();
    if (view === 'dashboard' || (!workspaceIdPattern.test(repo ?? '') && !manual)) {
        showHome();
        if (githubLogin) { void refreshDashboard(); }
    } else if (repo && workspaceIdPattern.test(repo)) {
        if (project?.id !== repo || !project.github || byId('workspace').hidden) {
            showHome();
            if (!githubLogin) { byId('home-status').textContent = appSession.enabled && !appSession.user ? 'Sign in to CodeMap to open this repository.' : 'Connect GitHub to open this repository.'; return; }
            await reopenWorkspace(repo, true);
            if (generation !== navigation || byId('workspace').hidden) { return; }
        }
    } else if (manual && project?.id === manual && !project.github) {
        showWorkbench();
        if (byId('network-view').hidden === false) { showGraph('network'); }
    } else if (manual) {
        showHome();
        byId('workspace-id').value = manual;
        byId('home-status').textContent = 'Reconnect this workspace to resume. Credentials are never saved in the URL.';
        return;
    }
    if (generation !== navigation) { return; }
    closePage();
    if (!byId('workspace').hidden) {
        const type = query.get('graph') || byId('default-graph').value;
        if (graphButtons.some(button => button.dataset.graph === type)) { showGraph(type); }
        const file = query.get('file') || currentMap.entry;
        if (file && file !== selected) { await choose(file, 1, false); }
    }
    if (generation !== navigation) { return; }
    const panel = query.get('panel');
    if (!byId('workspace').hidden) {
        if (panel === 'memory') {
            setPane('inspector');
            inspect(byId('memory-tab'));
        } else {
            if (['diagram', 'files', 'inspector'].includes(panel)) { setPane(panel); }
            if (!memoryPanel.hidden) { inspect(byId('code-tab')); }
        }
    }
    const requestedPage = query.get('page');
    const page = ['profile', 'shortcuts'].includes(requestedPage) ? 'settings' : requestedPage;
    if (requestedPage === 'shortcuts') { document.querySelector('.settings-shortcuts').open = true; }
    if (page && [...sidebar.querySelectorAll('[data-page]')].some(button => button.dataset.page === page)) { accountPage(page); }
    if (page === 'settings' && query.get('section') === 'billing') {
        byId('account-billing').scrollIntoView({ block: 'center' });
    }
}
window.addEventListener('popstate', () => {
    if (mobile.matches) { for (const dialog of document.querySelectorAll('dialog[open]')) { dialog.close(); } }
    void restoreRoute();
});

function lastWorkspace() {
    if (!githubLogin) { return; }
    try {
        const id = localStorage.getItem(`codemap.last-workspace.${appSession.user ? profileKey() : githubLogin}`);
        return id && workspaceIdPattern.test(id) ? id : undefined;
    } catch { return; }
}

function rememberWorkspace(id) {
    try { if (githubLogin) { localStorage.setItem(`codemap.last-workspace.${appSession.user ? profileKey() : githubLogin}`, id); } } catch { /* Browser storage is optional. */ }
}

const welcomeIntro = byId('home-intro').textContent;
function updateHome(session) {
    const signIn = githubSignInPath();
    for (const id of ['home-sign-in', 'github-sign-in']) { byId(id).href = signIn; }
    byId('home-sign-in').hidden = !!session.login;
    byId('home-repositories').hidden = !session.login;
    byId('home-resume').hidden = !lastWorkspace();
    byId('eyebrow').textContent = session.login ? '@' + session.login : 'Personal workspace';
    byId('home-intro').textContent = session.login ? 'Manage your repositories, indexes, and agent access.' : welcomeIntro;
}
const githubMessage = message => { byId('github-message').textContent = message; };
const github = (action, query, options) => requestJson(`/github/ui/${action}`, query, options);

const pushedDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const repoPageSize = 50;
let visibleRepos = repoPageSize;

function renderRepositories(append = false) {
    const term = byId('github-filter').value.trim().toLowerCase();
    const matches = repositories.filter(repo => repo.name.toLowerCase().includes(term));
    const list = byId('github-repos');
    if (!append) {
        visibleRepos = 0;
        list.replaceChildren();
        list.scrollTop = 0;
    }
    byId('github-count').textContent = matches.length + (matches.length === 1 ? ' repository' : ' repositories');
    for (const repo of matches.slice(visibleRepos, visibleRepos + repoPageSize)) {
        const row = create('li');
        const button = create('button', 'repo-row');
        button.type = 'button';
        const info = create('span', 'repo-row-info');
        const date = repo.pushed ? pushedDate.format(repo.pushed) : 'No push date';
        if (repo.pushed) { button.title = 'Last pushed ' + new Date(repo.pushed).toLocaleString(); }
        const visibility = repo.private === undefined ? '' : repo.private ? 'Private · ' : 'Public · ';
        info.append(create('strong', '', repo.name), create('small', '', visibility + date));
        button.disabled = !repo.connected && repo.canConnect === false;
        const action = create('span', 'repo-action', repo.connected ? 'Open graph' : button.disabled ? 'Admin required' : 'Connect');
        if (!button.disabled) { action.append(uiIcon(repo.connected ? 'arrow' : 'plus')); }
        button.append(uiIcon('repo'), info, action);
        button.addEventListener('click', () => void openRepository(repo));
        row.append(button);
        list.append(row);
    }
    if (!matches.length) {
        list.append(create('li', 'file-message', term ? 'No matching repositories. Try another owner or name.' :
            'No readable repositories. Check the GitHub App’s access below.'));
    }
    if (append) { list.children[visibleRepos]?.querySelector('button')?.focus(); }
    visibleRepos += repoPageSize;
    byId('github-more-repos').hidden = matches.length <= visibleRepos;
}

// GitHub paginates by installation. Sort all pages for the chosen owner before
// exposing any rows, so page two can supply the first result.
let repositoryRequest = 0;
async function listRepositories() {
    const view = githubView;
    const request = ++repositoryRequest;
    const current = () => request === repositoryRequest && view === githubView && connection.open;
    const installationId = byId('github-installation').value;
    const found = new Map();
    repositories = [];
    byId('github-filter').value = '';
    byId('github-results').hidden = true;
    byId('github-retry').hidden = true;
    githubMessage('Loading repositories…');
    try {
        let page = 1;
        while (page) {
            const data = await github('repositories', { installationId, page });
            if (!current()) { return; }
            for (const repo of data.repositories) {
                found.set(repo.id, { ...repo, installationId, pushed: Date.parse(repo.pushedAt) || 0 });
            }
            page = data.next;
            if (page) { githubMessage('Loading repositories… ' + found.size + ' found'); }
        }
        repositories = [...found.values()].sort((a, b) => b.pushed - a.pushed || a.name.localeCompare(b.name));
        byId('github-results').hidden = false;
        renderRepositories();
        githubMessage('');
    } catch (error) {
        if (current()) {
            byId('github-retry').hidden = false;
            void githubError(error);
        }
    }
}

async function listInstallations(view) {
    const select = byId('github-installation');
    const owners = new Map();
    byId('github-retry').hidden = true;
    byId('github-installations').hidden = true;
    byId('github-results').hidden = true;
    githubMessage('Loading GitHub accounts…');
    try {
        let page = 1;
        while (page) {
            const data = await github('installations', { page });
            if (view !== githubView || !connection.open) { return; }
            for (const owner of data.installations) { owners.set(owner.id, owner); }
            page = data.next;
        }
        select.replaceChildren();
        const personal = item => item.account.toLowerCase() === githubLogin.toLowerCase();
        const sorted = [...owners.values()].sort((a, b) =>
            Number(personal(b)) - Number(personal(a)) || a.account.localeCompare(b.account));
        for (const item of sorted) {
            const suffix = item.type === 'Organization' ? ' · Organization' : personal(item) ? ' · Personal' : '';
            select.add(new Option(item.account + suffix, item.id));
        }
        if (!owners.size) {
            githubMessage('Install the CodeMap GitHub App on your account or ask an organization admin to grant access.');
            return;
        }
        byId('github-installations').hidden = false;
        await listRepositories();
    } catch (error) {
        if (view === githubView && connection.open) {
            byId('github-retry').hidden = false;
            void githubError(error);
        }
    }
}

async function loadWorkspace(id, current, report) {
    const deadline = Date.now() + 75_000;
    while (current() && Date.now() < deadline) {
        const active = { id, github: true };
        const status = await load(active, 'status', {});
        if (!current()) { return; }
        if (status.revision) {
            const map = await load(active, 'map', { folder: '' });
            return { active: { ...active, name: status.repository }, map };
        }
        if (status.state === 'disconnected') { throw new Error('CodeMap could not access this repository. Check its access on GitHub.'); }
        if (status.state === 'error') { throw new Error('CodeMap could not index this repository. Open it from Repositories to retry.'); }
        report(status.state === 'syncing' ? 'Indexing repository…' : 'Waiting to index repository…');
        await new Promise(resolve => setTimeout(resolve, 1500));
    }
    if (current()) { report('Indexing is taking longer than expected. Open the repository again to check its progress.'); }
}

async function openRepository(repo) {
    const attempt = ++connectAttempt;
    const current = () => attempt === connectAttempt && connection.open;
    githubMessage(`Connecting ${repo.name}…`);
    try {
        const workspace = repo.workspace ? { id: repo.workspace } :
            await github('connect', { installationId: repo.installationId, repositoryId: repo.id }, { method: 'POST' });
        const ready = await loadWorkspace(workspace.id, current, githubMessage);
        if (ready && current()) { connection.close(); showProject(ready.active, ready.map); recordRoute(); }
    } catch (error) { if (current()) { void githubError(error); } }
}

async function reopenWorkspace(id, restoring = false) {
    const attempt = ++connectAttempt;
    const current = () => attempt === connectAttempt && !byId('web-home').hidden;
    const report = message => { byId('home-status').textContent = message; };
    const resume = byId('home-resume');
    resume.disabled = true;
    report('Opening repository…');
    try {
        const ready = await loadWorkspace(id, current, report);
        if (ready && current()) { report(''); showProject(ready.active, ready.map); if (!restoring) { recordRoute(); } }
    } catch (error) {
        if (current()) {
            report(error.status === 401 ? 'This workspace is unavailable to your account. Choose a repository to continue.' : error.message);
        }
    } finally { resume.disabled = false; }
}

async function githubError(error) {
    if (error.status === 401) {
        await loadGitHub();
        githubMessage(appSession.enabled && !appSession.user ? 'Sign in to CodeMap to continue.' : 'Reconnect GitHub to continue.');
    } else { githubMessage(error.message); }
}

async function loadGitHub(message = '', initialize = false) {
    const view = ++githubView;
    try {
        const accountSession = await requestJson('/auth/session');
        if (view !== githubView) { return; }
        const session = await github('session');
        if (view !== githubView) { return; }
        appSession = accountSession;
        githubConnectedLogin = session.connectedLogin || session.login;
        githubNeedsReconnect = !!session.needsReconnect;
        if (!session.enabled) {
            byId('home-sign-in').hidden = true;
            byId('home-repositories').hidden = false;
            byId('home-repositories').textContent = 'Connect workspace';
            byId('home-intro').textContent = 'Connect a workspace to explore dependencies, trace imports, and inspect source code.';
            githubEnabled = false;
            profile();
            applyAccountSession();
            return;
        }
        if (githubLogin !== session.login) {
            dashboardRequest++;
            byId('dashboard-repos').replaceChildren();
            byId('picker-list').replaceChildren();
            dashboardRepos = [];
            syncBreakdown([]);
            byId('repo-query').value = '';
            byId('repo-state').value = ''; syncChoice(byId('repo-state'));
            filterDashboard();
        }
        githubLogin = session.login;
        byId('github-connection').hidden = false;
        byId('manual-connection').hidden = !!session.browserOnly;
        updateHome(session);
        byId('repo-dashboard').hidden = !session.login;
        if (initialize && !locationUrl.searchParams.has('workspace')) {
            const id = locationUrl.searchParams.get('repo');
            if (githubResult && session.login && id && workspaceIdPattern.test(id)) { await reopenWorkspace(id, true); }
            else if (!session.login && id && workspaceIdPattern.test(id)) { byId('home-status').textContent = appSession.enabled && !appSession.user ? 'Sign in to CodeMap to open this repository.' : 'Connect GitHub to open this repository.'; }
        }
        if (session.login && (!initialize || githubResult) && !byId('web-home').hidden) { void refreshDashboard(); }
        byId('connect-label').textContent = session.login ? 'Repositories' : 'Connect repository';
        byId('connect').title = byId('connect-label').textContent;
        byId('workspace-connect-title').hidden = true;
        byId('repo-connect-title').hidden = false;
        if (!githubEnabled) { byId('manual-connection').open = false; }
        githubEnabled = true;
        profile();
        applyAccountSession();
        if (!session.login && project?.github) { closeProject(); recordRoute(undefined, true); }
        if (!connection.open) { return; }
        byId('github-welcome').hidden = !!session.login;
        byId('github-picker').hidden = !session.login;
        githubMessage(message);
        if (!session.login) { return; }
        byId('github-account').textContent = `@${session.login}`;
        const installLink = byId('github-install-link');
        installLink.hidden = !session.installUrl;
        if (session.installUrl) { installLink.href = session.installUrl; }
        await listInstallations(view);
    } catch (error) {
        if (view === githubView) {
            githubMessage(error.message);
            byId('home-status').textContent = 'Unable to check sign in. Refresh or try again.';
        }
    }
}

byId('github-installation').addEventListener('change', () => { connectAttempt++; void listRepositories(); });
byId('github-retry').addEventListener('click', () => {
    if (byId('github-installations').hidden) { void listInstallations(githubView); }
    else { void listRepositories(); }
});
byId('github-more-repos').addEventListener('click', () => renderRepositories(true));
byId('github-filter').addEventListener('input', () => renderRepositories());
async function disconnectGitHub(event) {
    const button = event.currentTarget;
    button.disabled = true;
    connectAttempt++;
    try {
        await github('sign-out', {}, { method: 'POST' });
        if (project?.github) { closeProject(); }
        else { showHome(); }
        byId('home-status').textContent = '';
        byId('github-picker').hidden = true;
        recordRoute(undefined, true);
        await loadGitHub(appSession.enabled ? 'GitHub disconnected.' : 'Signed out of CodeMap.');
    } catch (error) { announce(error.message, 'error'); }
    finally { button.disabled = false; }
}
byId('github-settings').addEventListener('click', () => {
    byId('connect-dialog').close();
    accountPage('settings'); recordRoute('settings');
});
byId('profile-github-disconnect').addEventListener('click', disconnectGitHub);
let dashboardRequest = 0;
let dashboardRepos = [];
let agentWorkspace;
let agentRequest = 0;

byId('dashboard-settings').onclick = () => sidebar.querySelector('[data-page=settings]').click();
byId('clear-repo-filter').onclick = () => {
    byId('repo-state').value = ''; syncChoice(byId('repo-state'));
    byId('repo-query').value = '';
    filterDashboard();
    byId('repo-query').focus();
};
const syncTones = {
    ready: 'success', queued: 'progress', syncing: 'progress', pending: 'progress',
    stale: 'warning', error: 'error', disconnected: 'error'
};
// Each arc represents one or more imports between groups of adjacent files.
// Combine paths per weight so large dashboards need only a few SVG elements per card.
function importArcs({ columns, arcs }) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 320 66');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('import-arcs');
    const x = i => Math.round(6 + 308 * i / Math.max(1, columns - 1));
    const lines = ['', '', '', ''];
    for (const [from, to, weight] of arcs) {
        const start = x(from), end = x(to);
        const top = 60 - Math.round(74 * Math.sqrt((end - start) / 308));
        lines[Math.min(2, weight - 1)] += `M${start} 60C${start} ${top} ${end} ${top} ${end} 60`;
    }
    for (let i = 0; i < columns; i++) { lines[3] += `M${x(i)} 60h.1`; }
    lines.forEach((d, i) => {
        if (!d) { return; }
        const path = document.createElementNS(svg.namespaceURI, 'path');
        path.setAttribute('d', d);
        path.setAttribute('stroke-width', [1, 1.3, 1.7, 3.6][i]);
        path.setAttribute('opacity', [.44, .7, .9, 1][i]);
        svg.append(path);
    });
    return svg;
}

function repoPreview(repo) {
    const preview = create('div', 'repo-preview');
    const { files, imports, language, arcs } = repo.preview;
    if (arcs.length) {
        preview.title = 'Arcs show imports between groups of indexed files. Thicker arcs mean more imports.';
        preview.append(importArcs(repo.preview));
    }
    const stats = create('div', 'repo-stats');
    if (language) { stats.append(create('span', 'repo-language', language)); }
    stats.append(create('span', '', files.toLocaleString() + (files === 1 ? ' file' : ' files')),
        create('span', '', imports.toLocaleString() + (imports === 1 ? ' import' : ' imports')));
    preview.append(stats);
    return preview;
}

function syncBreakdown(repos) {
    const complete = repos.length && repos.every(repo => repo.preview);
    byId('index-totals').hidden = !complete;
    if (complete) {
        for (const key of ['files', 'imports']) {
            byId('total-' + key).textContent = repos.reduce((total, repo) => total + repo.preview[key], 0).toLocaleString();
        }
    }
    const breakdown = byId('sync-breakdown');
    const ready = repos.filter(repo => repo.state === 'ready').length;
    const progress = repos.filter(repo => syncTones[repo.state] === 'progress').length;
    const percent = count => (100 * count / (repos.length || 1)) + '%';
    const meter = byId('sync-meter');
    meter.style.setProperty('--ready', percent(ready));
    meter.style.setProperty('--pending', percent(ready + progress));
    byId('sync-percent').textContent = Math.round(100 * ready / (repos.length || 1)) + '%';
    byId('sync-overview').hidden = !repos.length;
    // Mirror the status selector so the counts and filters stay in sync.
    for (const [index, option] of [...byId('repo-state').options].entries()) {
        const states = option.value.split(' ');
        const count = index ? repos.filter(repo => states.includes(repo.state)).length : repos.length;
        let button = breakdown.children[index];
        if (!button) {
            button = create('button', 'rail-link');
            if (index) {
                const tone = syncTones[states[0]];
                button.dataset.tone = tone;
                button.append(uiIcon(tone));
            }
            button.append(create('span', '', index ? option.text : 'All repositories'), create('strong'));
            button.onclick = () => {
                byId('repo-state').value = option.value; syncChoice(byId('repo-state'));
                filterDashboard();
                byId('repo-dashboard').scrollIntoView({ block: 'nearest' });
            };
            breakdown.append(button);
        }
        button.lastChild.textContent = count;
    }
}
function repositoryLayout(compact) {
    byId('compactRepositories').checked = compact;
    const toggle = byId('repo-layout');
    byId('dashboard-repos').classList.toggle('compact-list', compact);
    toggle.setAttribute('aria-pressed', String(compact));
    toggle.title = compact ? 'Show repository cards' : 'Show compact list';
    toggle.querySelector('use').setAttribute('href', compact ? '#i-grid' : '#i-list');
}
byId('repo-layout').onclick = () => {
    const compact = !byId('dashboard-repos').classList.contains('compact-list');
    repositoryLayout(compact);
    savePreference('compactRepositories', compact);
};

function filterDashboard() {
    const search = byId('repo-query').value.trim().toLowerCase();
    const status = byId('repo-state').value;
    const rows = byId('dashboard-repos').children;
    let matches = 0;
    for (const row of rows) {
        row.hidden = !row.querySelector('h3').textContent.toLowerCase().includes(search) ||
            (!!status && !status.split(' ').includes(row.dataset.state));
        if (!row.hidden) { matches++; }
    }
    byId('repo-empty').hidden = !rows.length || !!matches;
    for (const [index, button] of [...byId('sync-breakdown').children].entries()) {
        button.setAttribute('aria-pressed', String(index === byId('repo-state').selectedIndex));
    }
    byId('repo-matches').textContent = rows.length ? matches + ' of ' + rows.length : '';
}
byId('repo-query').addEventListener('input', filterDashboard);
byId('repo-state').addEventListener('change', filterDashboard);

let dashboardTimer, dashboardPending, dashboardAgain = false, retryDelay = 15000;
async function confirmDisconnect(repository, personal) {
    const dialog = byId('disconnect-alert');
    byId('disconnect-title').textContent = personal ? 'Disconnect ' + repository + '?' : 'Disconnect ' + repository + ' for everyone?';
    byId('disconnect-impact').textContent = personal ?
        'This removes the index, Agent Memory, and agent access for your CodeMap workspace. Files on GitHub will stay intact.' :
        'Everyone will lose the saved index, shared notes, agent access and receipts for this repository. Files on GitHub will stay intact.';
    dialog.returnValue = 'cancel';
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    return dialog.returnValue === 'disconnect';
}
function scheduleDashboard() {
    clearTimeout(dashboardTimer);
    dashboardTimer = setTimeout(() => {
        if (githubLogin && !document.hidden && !byId('web-home').hidden && !byId('disconnect-alert').open) { void refreshDashboard(); }
        else { scheduleDashboard(); }
    }, retryDelay);
}
function refreshDashboard() {
    clearTimeout(dashboardTimer);
    if (dashboardPending) { dashboardAgain = true; return dashboardPending; }
    dashboardPending = fetchDashboard().finally(() => {
        dashboardPending = undefined;
        const again = dashboardAgain;
        dashboardAgain = false;
        if (again && githubLogin) { void refreshDashboard(); }
        else { scheduleDashboard(); }
    });
    return dashboardPending;
}
async function fetchDashboard() {
    const request = ++dashboardRequest;
    const message = byId('dashboard-message');
    if (!byId('dashboard-repos').children.length) { feedback(message, 'Checking repository status…', 'progress'); }
    try {
        const data = await github('dashboard');
        retryDelay = data.partial ? Math.min(120000, retryDelay * 2) : 15000;
        if (request !== dashboardRequest) { return; }
        feedback(message, data.partial ? 'Some installations could not be checked. Retry refresh.' :
            data.repositories.length ? '' : 'Connect a repository to start exploring its code.', data.partial ? 'warning' : 'info');
        const focused = document.activeElement;
        const rowId = focused.closest('.repo-card')?.dataset.repo;
        const actionIndex = rowId ? [...focused.parentElement.children].indexOf(focused) : -1;
        byId('dashboard-repos').replaceChildren(...data.repositories.map(repo => {
            const row = create('li', 'repo-card');
            const state = { queued: 'Queued', ready: 'Up to date', syncing: 'Syncing', pending: 'Waiting to index', stale: 'Update failed · previous index available',
                error: 'Index failed', disconnected: 'Repository unavailable' }[repo.state] ?? repo.state;
            row.dataset.state = repo.state;
            row.dataset.repo = repo.id;
            const info = create('div', 'repo-info');
            const name = create('h3');
            const title = create('span');
            const slash = repo.repository.lastIndexOf('/') + 1;
            title.append(create('span', 'repo-owner', repo.repository.slice(0, slash)), repo.repository.slice(slash));
            name.append(uiIcon('repo'), title);
            const badge = create('p', 'sync-state');
            feedback(badge, state, syncTones[repo.state]);
            const checked = create('p', 'repo-checked', 'Waiting for first sync');
            if (repo.checkedAt) {
                const time = new Date(repo.checkedAt);
                const today = time.toDateString() === new Date().toDateString();
                checked.textContent = 'Checked ' + (today ? time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) :
                    time.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }));
                checked.title = time.toLocaleString();
            }
            info.append(name, badge, checked);
            if (repo.failure) { info.append(create('p', '', repo.failure)); }
            if (repo.revision) { info.append(create('code', 'repo-revision', repo.revision.slice(0, 8))); }
            const actions = create('div', 'diagram-actions');
            const open = create('button', 'primary', 'Open graph');
            open.type = 'button';
            open.addEventListener('click', () => void reopenWorkspace(repo.id));
            const reindex = create('button', 'quiet icon-action');
            reindex.title = 'Reindex';
            reindex.setAttribute('aria-label', 'Reindex');
            reindex.append(uiIcon('sync'), create('span', '', 'Reindex'));
            reindex.type = 'button';
            reindex.disabled = ['syncing', 'queued'].includes(repo.state);
            reindex.addEventListener('click', async () => {
                reindex.disabled = true;
                reindex.setAttribute('aria-busy', 'true');
                try {
                    await github('reindex', { workspace: repo.id }, { method: 'POST' });
                    await refreshDashboard();
                } catch (error) { feedback(message, error.message, 'error'); }
                finally { reindex.removeAttribute('aria-busy'); reindex.disabled = false; }
            });
            const agents = create('button', 'quiet repo-agent');
            agents.title = 'Connect agent';
            agents.setAttribute('aria-label', 'Connect agent');
            agents.append(uiIcon('agent'), create('span', '', 'Connect agent'));
            agents.type = 'button';
            agents.addEventListener('click', () => void openAgentConnections(repo));
            actions.append(open, agents, reindex);
            if (repo.admin) {
                const remove = create('button', 'quiet disconnect icon-action');
                remove.title = 'Disconnect';
                remove.setAttribute('aria-label', 'Disconnect');
                remove.append(uiIcon('trash'), create('span', '', 'Disconnect'));
                remove.onclick = async () => {
                    if (!await confirmDisconnect(repo.repository, repo.id.startsWith('ghp-'))) { remove.focus({ preventScroll: true }); return; }
                    remove.disabled = true;
                    try {
                        await github('disconnect', { workspace: repo.id }, { method: 'POST' });
                        if (project?.id === repo.id) { closeProject(); recordRoute(undefined, true); }
                        if (lastWorkspace() === repo.id) {
                            try { localStorage.removeItem('codemap.last-workspace.' + (appSession.user ? profileKey() : githubLogin)); } catch {}
                            byId('home-resume').hidden = true;
                        }
                        await refreshDashboard();
                    } catch (error) { feedback(message, error.message, 'error'); remove.disabled = false; }
                };
                actions.append(remove);
            }
            open.append(uiIcon('arrow'));
            row.append(info);
            if (repo.preview) {
                const tint = [...repo.repository].reduce((hash, c) => (hash * 31 + c.codePointAt(0)) >>> 0, 0);
                row.style.setProperty('--map-color', ['#67e0ac', '#89baff', '#c4a3ff', '#ffc37c', '#69dcee'][tint % 5]);
                row.append(repoPreview(repo));
            }
            row.append(actions);
            return row;
        }));
        dashboardRepos = data.repositories;
        syncBreakdown(dashboardRepos);
        if (!account.hidden && !byId('project-picker').hidden) { renderPicker(); }
        if (!account.hidden && !project && (!byId('usage-page').hidden || !byId('connections-page').hidden)) { contextRail(); }
        filterDashboard();
        updateWelcome();
        if (rowId) {
            const row = [...byId('dashboard-repos').children].find(item => item.dataset.repo === rowId && !item.hidden);
            const action = row?.querySelectorAll('button')[actionIndex];
            (action && !action.disabled ? action : byId('repo-query')).focus({ preventScroll: true });
        }
    } catch (error) {
        retryDelay = Math.min(120000, retryDelay * 2);
        if (request === dashboardRequest) { feedback(message, error.message, 'error'); }
    }
}

async function listAgentConnections() {
    const id = agentWorkspace;
    const request = ++agentRequest;
    const data = await github('agents', { workspace: id });
    if (id !== agentWorkspace || request !== agentRequest) { return; }
    byId('web-agent-list').replaceChildren(...data.agents.map(grant => {
        const row = create('li');
        const revoke = create('button', 'quiet', 'Revoke');
        revoke.type = 'button';
        revoke.addEventListener('click', async () => {
            revoke.disabled = true;
            try {
                await github('agent-revoke', { workspace: id, id: grant.id }, { method: 'POST' });
                if (id === agentWorkspace) {
                    byId('web-agent-token').value = ''; byId('web-agent-prompt').value = '';
                    byId('web-agent-result').hidden = true;
                    feedback(byId('web-agent-message'), 'Access revoked for ' + grant.name + '.', 'success');
                    await listAgentConnections();
                }
            } catch (error) { feedback(byId('web-agent-message'), error.message, 'error'); revoke.disabled = false; }
        });
        const renew = create('button', 'quiet', 'Make persistent');
        renew.type = 'button';
        renew.hidden = grant.persistent || !grant.canPersist;
        renew.addEventListener('click', async () => {
            renew.disabled = true;
            try {
                await github('agent-renew', { workspace: id, id: grant.id }, { method: 'POST' });
                if (id === agentWorkspace) {
                    feedback(byId('web-agent-message'), 'Connection is now persistent. Your existing agent credential still works.', 'success');
                    await listAgentConnections();
                }
            } catch (error) { feedback(byId('web-agent-message'), error.message, 'error'); renew.disabled = false; }
        });
        row.append(create('span', '', grant.name + (grant.write ? ' · Shared memory write' : ' · Read only') +
            (grant.lastUsed ? ' · Used ' + new Date(grant.lastUsed).toLocaleString() : ' · Unused') + ' · ' + (grant.persistent ? 'Persistent · No scheduled expiry' : `Session connection · Expires ${new Date(grant.expires).toLocaleString()}`)), renew, revoke);
        return row;
    }));
}

async function openAgentConnections(repo) {
    agentWorkspace = repo.id;
    byId('agent-name').value = '';
    byId('agent-write').checked = false;
    byId('agent-write').disabled = !repo.admin;
    byId('agent-write').parentElement.hidden = !repo.admin;
    byId('web-agent-repo').textContent = repo.repository;
    byId('web-agent-result').hidden = true;
    byId('web-agent-token').value = ''; byId('web-agent-prompt').value = '';
    byId('web-agent-message').textContent = '';
    byId('web-agent-list').replaceChildren();
    byId('web-agent-local').textContent = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ?
        'This local endpoint is reachable by agents on this computer. Cloud agents will need the published HTTPS endpoint when CodeMap is hosted.' : '';
    byId('web-agent-dialog').showModal();
    try { await listAgentConnections(); } catch (error) { feedback(byId('web-agent-message'), error.message, 'error'); }
}

byId('agent-check').addEventListener('click', async () => {
    const id = agentWorkspace;
    const message = byId('web-agent-message');
    feedback(message, 'Checking repository access…', 'progress');
    try {
        const status = await load({ github: true, id }, 'status', {});
        if (id === agentWorkspace) {
            feedback(message, status.revision ? 'Access verified. Index available · ' + status.revision.slice(0, 12) +
                '. Last use below confirms agent authentication.' : 'Index unavailable · ' + (status.failure || status.state), status.revision ? 'success' : 'warning');
        }
    } catch (error) { if (id === agentWorkspace) { feedback(message, error.message, 'error'); } }
});
byId('web-agent-create').addEventListener('click', async event => {
    const id = agentWorkspace;
    const button = event.currentTarget;
    const write = byId('agent-write').checked;
    button.disabled = true;
    try {
        const data = await github('agent-create', { workspace: id, name: byId('agent-name').value.trim() || 'My agent',
            scope: write ? 'memory-write' : 'read' }, { method: 'POST' });
        if (id !== agentWorkspace || !byId('web-agent-dialog').open) { return; }
        byId('web-agent-token').value = data.credential;
        byId('web-agent-url').value = data.endpoint;
        byId('web-agent-result').hidden = false;
        byId('web-agent-prompt').value = agentSetupPrompt(data.endpoint, data.credential, byId('web-agent-repo').textContent, write);
        feedback(byId('web-agent-message'), data.persistent ?
            'Paste the setup prompt into a trusted agent. This connection survives logout and deployments. GitHub access renews automatically. Use Revoke to end access.' :
            'This deployment uses session connections. Sign in with a CodeMap account to create a persistent connection.', 'info');
        await listAgentConnections();
    } catch (error) { feedback(byId('web-agent-message'), error.message, 'error'); }
    finally { button.disabled = false; }
});
byId('web-agent-copy-prompt').addEventListener('click', async () => {
    const field = byId('web-agent-prompt');
    try { await navigator.clipboard.writeText(field.value); announce('Setup prompt copied. Paste it into a trusted agent.', 'success'); }
    catch { field.closest('details').open = true; field.focus(); field.select(); announce('Select and copy the highlighted setup prompt.'); }
});
byId('web-agent-copy').addEventListener('click', () => void copy(byId('web-agent-token').value, byId('web-agent-token')));
byId('web-agent-close').addEventListener('click', () => byId('web-agent-dialog').close());
byId('web-agent-dialog').addEventListener('close', () => { agentWorkspace = undefined; agentRequest++; byId('web-agent-token').value = ''; byId('web-agent-prompt').value = ''; });
byId('dashboard-refresh').addEventListener('click', async event => {
    const button = event.currentTarget;
    if (button.getAttribute('aria-busy') === 'true') { return; }
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-label', 'Refreshing…');
    try { await refreshDashboard(); }
    finally {
        button.removeAttribute('aria-busy');
        button.setAttribute('aria-label', 'Refresh status');
    }
});
byId('dashboard').addEventListener('click', () => {
    connectAttempt++;
    fileRequest++;
    mapRequest++;
    impactRequest++;
    clearTimeout(filterTimeout);
    dismissTrace();
    showHome();
    recordRoute();
    byId('home-status').textContent = '';
    byId('home-resume').hidden = !lastWorkspace();
    byId('home-title').focus({ preventScroll: true });
    if (githubLogin) { void refreshDashboard(); }
    else { void loadGitHub(); }
});
scheduleDashboard();

byId('home-repositories').addEventListener('click', () => { connectAttempt++; byId('connect').click(); });
byId('home-resume').addEventListener('click', () => { const id = lastWorkspace(); if (id) { void reopenWorkspace(id); } });
byId('connect').addEventListener('click', () => {
    if (appSession.enabled && !appSession.user) { location.assign(accountSignInPath()); return; }
    if (appSession.enabled && !githubLogin && githubEnabled) { location.assign(githubSignInPath()); return; }
    byId('connect-error').textContent = '';
    byId('github-picker').hidden = true;
    if (githubEnabled) { githubMessage('Checking GitHub connection…'); }
    connection.showModal();
    void loadGitHub();
});
byId('mobile-connect').addEventListener('click', () => byId('connect').click());
byId('selection-source').addEventListener('click', () => {
    setExpanded(false);
    setPane('inspector');
    inspect(byId('code-tab'));
    byId('source').focus({ preventScroll: true });
    recordRoute();
});
byId('selection-trace').addEventListener('click', () => {
    showGraph('dependencies');
    recordRoute();
    byId('trace-imports').click();
    byId('trace-status').focus();
});
byId('close-connect').addEventListener('click', () => connection.close());
connection.addEventListener('close', () => { connectAttempt++; githubView++; byId('workspace-token').value = ''; });
const hint = locationUrl.searchParams.get('workspace');
if (hint && /^[a-z0-9][a-z0-9-]{0,62}$/.test(hint)) { byId('workspace-id').value = hint; }
byId('connect-form').addEventListener('submit', async event => {
    event.preventDefault();
    const attempt = ++connectAttempt;
    const submit = byId('connect-submit');
    const active = { id: byId('workspace-id').value.trim(), token: byId('workspace-token').value.trim() };
    byId('connect-error').textContent = '';
    submit.disabled = true;
    submit.textContent = 'Connecting…';
    try {
        const map = await load(active, 'map', { folder: '' });
        if (attempt !== connectAttempt || !connection.open) { return; }
        connection.close();
        showProject(active, map);
        recordRoute();
    } catch (error) {
        if (attempt === connectAttempt) {
            byId('connect-error').textContent = error.message;
            if (error.status === 401) { byId('workspace-token').select(); }
        }
    }
    finally { submit.disabled = false; submit.textContent = 'Connect workspace'; }
});

const agent = byId('agent-dialog');
byId('agents').addEventListener('click', () => {
    byId('mcp-url').value = new URL(`/workspaces/${project.id}/mcp`, window.location.origin).href;
    agent.showModal();
});
byId('close-agents').addEventListener('click', () => agent.close());
byId('copy-mcp').addEventListener('click', () => void copy(byId('mcp-url').value, byId('mcp-url')));
byId('copy-path').addEventListener('click', () => { if (selected) { void copy(selected); } });
const memoryPanel = byId('agent-memory');
const memoryNotes = byId('agent-memory-notes');
const memoryMore = byId('agent-memory-more');
let memoryRequest = 0;
let memoryNext;
let memoryQuery = '';

async function loadMemory(offset = 0) {
    const active = project;
    if (!active) { return; }
    const request = ++memoryRequest;
    const status = byId('agent-memory-status');
    memoryMore.hidden = true;
    if (!offset) { memoryNotes.replaceChildren(); }
    memoryNotes.setAttribute('aria-busy', 'true');
    status.textContent = 'Loading project notes…';
    try {
        const result = await load(active, 'memory', { query: memoryQuery, offset });
        if (request !== memoryRequest || active !== project) { return; }
        for (const note of result.notes) {
            const article = create('article', 'agent-note');
            const freshness = { current: 'Source current', stale: 'Source changed', uncited: 'Uncited' };
            const meta = create('div', 'agent-note-meta');
            meta.append(create('strong', '', note.kind.replaceAll('-', ' ')), create('span', '', note.author),
                create('span', 'note-' + note.freshness, freshness[note.freshness]),
                create('time', '', new Date(note.updated).toLocaleDateString()));
            article.append(meta, create('h3', '', note.title));
            if (note.title !== note.body) { article.append(create('p', 'agent-note-body', note.body)); }
            for (const source of note.sources) {
                if (result.revision !== currentMap.revision || note.freshness === 'stale') {
                    article.append(create('p', '', `${source.path}:${source.start}–${source.end} · Check the latest revision`));
                    continue;
                }
                const link = create('button', 'quiet note-source', `${source.path}:${source.start}–${source.end}`);
                link.onclick = () => {
                    closePage();
                    setExpanded(false);
                    setPane('inspector');
                    inspect(byId('code-tab'));
                    byId('code-tab').focus({ preventScroll: true });
                    void choose(source.path, source.start);
                };
                article.append(link);
            }
            memoryNotes.append(article);
        }
        const count = memoryNotes.childElementCount;
        status.textContent = count ? `${count} shared ${count === 1 ? 'note' : 'notes'} shown` :
            memoryQuery ? 'No shared notes match this search.' : 'No shared notes yet. Connect an agent with memory write access to save the first note.';
        memoryNext = result.next;
        memoryMore.hidden = memoryNext === undefined;
    } catch (error) {
        if (request === memoryRequest && active === project) {
            status.textContent = error.message;
            memoryMore.hidden = !offset;
        }
    } finally {
        if (request === memoryRequest) { memoryNotes.setAttribute('aria-busy', 'false'); }
    }
}

function openMemory() {
    if (!project) { return; }
    const returning = byId('workspace').hidden;
    showWorkbench();
    if (returning) { showGraph(graphType || 'network'); }
    setExpanded(false);
    setPane('inspector');
    inspect(byId('memory-tab'));
    byId('memory-tab').focus({ preventScroll: true });
    recordRoute();
}
byId('agent-memory-search').onsubmit = event => {
    event.preventDefault();
    memoryQuery = byId('agent-memory-query').value.trim();
    void loadMemory();
};
memoryMore.onclick = () => void loadMemory(memoryNext);
// Snapshot the inspected page. Keep credentials, URL parameters and browser state out of the handoff.
const handoff = byId('handoff');
byId('handoff-open').onclick = () => {
    const view = currentView;
    if (!view) { return; }
    const lines = [
        'Repository: ' + (project.name || project.id),
        'Source: ' + view.file.path + ':' + view.start + '–' + view.end
    ];
    if (view.revision) { lines.push('Index: ' + view.revision); }
    if (!byId('stale-index').hidden) { lines.push('Index changed. Refresh before relying on these references.'); }
    if (activeSymbol) { lines.push('Declaration: ' + activeSymbol.name + ' at line ' + activeSymbol.start); }
    lines.push('', 'Static imports only');
    for (const [key, name] of [['outgoing', 'Imports'], ['incoming', 'Imported by']]) {
        const paths = view[key].slice(0, 8).map(file => file.path);
        lines.push(name + ' (' + view.counts[key] + ')');
        lines.push(...paths.map(path => '- ' + path));
        if (paths.length < view.counts[key]) { lines.push('… ' + (view.counts[key] - paths.length) + ' more'); }
    }
    const source = byId('handoff-source');
    source.checked = false;
    const content = byId('handoff-content');
    const status = byId('handoff-status');
    const preview = () => {
        content.value = lines.join('\n') + (source.checked ? '\n\n' + view.source : '');
        status.textContent = '';
    };
    source.onchange = preview;
    preview();
    handoff.showModal();
};
byId('handoff-copy').onclick = async () => {
    const content = byId('handoff-content');
    try {
        await navigator.clipboard.writeText(content.value);
        byId('handoff-status').textContent = 'Handoff copied.';
    } catch {
        content.select();
        byId('handoff-status').textContent = 'Copy the selected text using your device’s Copy command.';
    }
};
handoff.onclose = () => {
    byId('handoff-content').value = '';
    byId('handoff-source').onchange = null;
};

byId('impact').addEventListener('click', async () => {
    if (!project || !selected) { return; }
    const request = ++impactRequest;
    const result = byId('impact-report');
    const control = byId('impact');
    const symbol = activeSymbol;
    let title = symbol ? `Impact of ${symbol.name}` : 'Change impact';
    const parameters = { path: selected };
    if (symbol) { Object.assign(parameters, { symbol: symbol.name, line: symbol.start }); }
    result.hidden = false;
    control.disabled = true;
    result.replaceChildren(create('h3', '', title), create('p', '', 'Checking referenced files…'));
    try {
        let report;
        try { report = await load(project, 'impact', parameters); }
        catch (error) {
            if (!symbol || !(error instanceof Error) || error.message !== 'Symbol was not found in the specified source file and line') { throw error; }
            if (request !== impactRequest) { return; }
            report = await load(project, 'impact', { path: parameters.path });
            title = 'File-level impact';
        }
        if (request !== impactRequest) { return; }
        result.replaceChildren(create('h3', '', title), ...report.items.map(item => create('pre', '', item)), create('p', '', report.note));
        if (report.omitted) { result.append(create('p', '', `${report.omitted} items exceeded the report size.`)); }
    } catch (error) { if (request === impactRequest) { result.replaceChildren(create('h3', '', title), create('p', '', error.message)); } }
    finally { if (request === impactRequest) { control.disabled = false; } }
});
function syncSearchControl() {
    const hasQuery = !!byId('filter').value;
    byId('clear-filter').hidden = !hasQuery;
    byId('filter-shortcut').hidden = hasQuery;
}

function clearFileSearch() {
    clearTimeout(filterTimeout);
    byId('filter').value = '';
    byId('filter').focus();
    syncSearchControl();
    void refreshList();
}

byId('filter').addEventListener('input', () => {
    clearTimeout(filterTimeout);
    syncSearchControl();
    mapRequest++;
    byId('more').disabled = true;
    filterTimeout = setTimeout(() => void refreshList(), 180);
});
byId('filter').addEventListener('keydown', event => {
    if (event.key === 'Escape' && event.currentTarget.value) { event.preventDefault(); clearFileSearch(); }
});
byId('clear-filter').addEventListener('click', clearFileSearch);
byId('file-location').addEventListener('click', () => void revealFile());
byId('collapse-folders').addEventListener('click', () => {
    expandedFolders.clear();
    renderFiles();
    byId('file-list').querySelector('button')?.focus();
});
byId('file-list').addEventListener('keydown', event => {
    const row = event.target;
    if (!row.matches('[data-folder], [data-path]')) { return; }
    const rows = [...byId('file-list').querySelectorAll('[data-folder], [data-path]')];
    const index = rows.indexOf(row);
    let destination;
    switch (event.key) {
        case 'ArrowUp': destination = rows[index - 1]; break;
        case 'ArrowDown': destination = rows[index + 1]; break;
        case 'Home': destination = rows[0]; break;
        case 'End': destination = rows.at(-1); break;
        case 'ArrowRight':
            if (row.dataset.folder !== undefined && row.getAttribute('aria-expanded') === 'false') { toggleFolder(row.dataset.folder); }
            else { destination = rows.find(item => item.dataset.parent === row.dataset.folder); }
            break;
        case 'ArrowLeft':
            if (row.getAttribute('aria-expanded') === 'true') { toggleFolder(row.dataset.folder); }
            else { destination = rows.find(item => item.dataset.folder === row.dataset.parent); }
            break;
        default: return;
    }
    event.preventDefault();
    destination?.focus();
});
byId('language').addEventListener('change', () => { clearTimeout(filterTimeout); void refreshList({ resetFolders: true }); });
byId('more').addEventListener('click', () => void refreshList({ append: true }));
byId('stale-index').onclick = () => byId('refresh').click();
byId('refresh').addEventListener('click', async () => {
    const active = project;
    const previous = selected;
    const request = ++mapRequest;
    try {
        const map = await load({ ...active }, 'map', { folder: '' });
        if (active !== project || request !== mapRequest) { return; }
        if (map.revision !== currentMap.revision) {
            const type = graphType;
            showProject(active, map, previous);
            showGraph(type);
            announce('Index updated. File tabs and filters were reset.', 'success');
        } else { announce('Index is up to date.', 'success'); }
    } catch (error) { announce(error.message, 'error'); }
});
byId('back').addEventListener('click', async () => {
    const file = history.pop();
    if (file && !await choose(file, undefined, false)) { history.push(file); }
});
byId('trace-imports').addEventListener('click', () => {
    if (!selected) { return; }
    dismissTrace();
    traceFrom = selected;
    byId('trace-panel').hidden = false;
    byId('trace-status').textContent = `Tracing from ${basename(selected)}. Choose a destination in Files or the graph.`;
});
byId('close-trace').addEventListener('click', () => { dismissTrace(); announce('Trace closed.'); byId('trace-imports').focus(); });
byId('previous-lines').addEventListener('click', () => void choose(selected, openFiles.get(selected)?.pages?.at(-1) ?? currentView.previous ?? 1, false, undefined, 'previous'));
byId('next-lines').addEventListener('click', () => void choose(selected, currentView.end + 1, false, undefined, 'next'));
document.addEventListener('keydown', event => {
    const searchShortcut = event.key === '/' || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k');
    if (account.hidden && searchShortcut && !byId('workspace').hidden && !document.querySelector('dialog[open]') &&
        !(event.target instanceof Element && event.target.matches('input, textarea, select, [contenteditable]'))) {
        event.preventDefault();
        setExpanded(false);
        setPane('files');
        if (wide.matches && document.body.classList.contains('compact-nav')) { sizeSidebar('full'); }
        byId('filter').focus();
    }
});
const panes = document.querySelectorAll('[data-pane]');
function setPane(name) {
    if (name === 'inspector') { toggleInspector(true); }
    if (name === 'files' && traceFrom) { announce('Choose a destination for the trace from ' + basename(traceFrom)); }
    byId('workspace').dataset.pane = name;
    syncMobileNavigation();
}
for (const button of panes) {
    button.addEventListener('click', () => {
        if (!project) { return; }
        const returning = byId('workspace').hidden;
        showWorkbench();
        if (returning) { showGraph(graphType || 'network'); }
        setExpanded(false);
        setPane(button.dataset.pane);
        recordRoute();
    });
}
function setExpanded(expanded, source = false) {
    const workspace = byId('workspace');
    workspace.classList.toggle('expanded', expanded && !source);
    workspace.classList.toggle('expanded-source', expanded && source);
    for (const [id, label, active] of [
        ['expand', 'Expand graph', expanded && !source],
        ['expand-source', 'Expand source', expanded && source]
    ]) {
        const button = byId(id);
        button.setAttribute('aria-pressed', String(active));
        button.title = active ? 'Restore panels' : label;
        button.setAttribute('aria-label', button.title);
    }
}
byId('expand').addEventListener('click', () => setExpanded(!byId('workspace').classList.contains('expanded')));
byId('expand-source').addEventListener('click', () => setExpanded(!byId('workspace').classList.contains('expanded-source'), true));
matchMedia('(max-width: 1080px)').addEventListener('change', () => setExpanded(false));
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) { return; }
    if (event.target.matches('input[type="search"]') && event.target.value) {
        event.preventDefault();
        event.target.value = '';
        event.target.dispatchEvent(new Event('input', { bubbles: true }));
        return;
    }
    if (document.body.classList.contains('menu-open')) { drawer(false); }
    else if (!account.hidden) { closePage(); recordRoute(); }
    else { setExpanded(false); }
});
let zoom = 100;
function setZoom(value) {
    zoom = Math.min(150, Math.max(70, value));
    byId('graph-inner').style.zoom = String(zoom / 100);
    byId('zoom-reset').textContent = zoom + '%';
    byId('zoom-out').disabled = zoom === 70;
    byId('zoom-in').disabled = zoom === 150;
    requestAnimationFrame(() => {
        const frame = byId('diagram-frame');
        frame.scrollLeft = (frame.scrollWidth - frame.clientWidth) / 2;
        drawEdges();
    });
}
byId('zoom-out').addEventListener('click', () => graphType === 'network' ? network.zoom(.8) : setZoom(zoom - 10));
byId('zoom-in').addEventListener('click', () => graphType === 'network' ? network.zoom(1.25) : setZoom(zoom + 10));
byId('zoom-reset').addEventListener('click', () => graphType === 'network' ? network.fit() : setZoom(100));
const activity = { 'File opens': 0, 'Graph switches': 0, 'Import traces': 0 };
const activityLog = [];
function recordActivity(type, detail) {
    activity[type]++;
    activityLog.unshift({ type, detail, time: new Date().toLocaleTimeString() });
    if (activityLog.length > 30) { activityLog.pop(); }
}
const inspectorTabs = [...document.querySelectorAll('.inspector [role=tab]')];
function inspect(tab) {
    const openingMemory = tab.id === 'memory-tab' && memoryPanel.hidden;
    for (const item of inspectorTabs) {
        item.setAttribute('aria-selected', String(item === tab));
        item.tabIndex = item === tab ? 0 : -1;
        byId(item.getAttribute('aria-controls')).hidden = item !== tab;
    }
    if (openingMemory) { void loadMemory(); }
}
for (const tab of inspectorTabs) {
    tab.addEventListener('click', () => { inspect(tab); recordRoute(); });
    tab.addEventListener('keydown', event => {
        const index = inspectorTabs.indexOf(tab);
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: -1 }[event.key];
        if (next === undefined) { return; }
        event.preventDefault();
        const target = inspectorTabs.at(next % inspectorTabs.length);
        inspect(target);
        recordRoute();
        target.focus();
    });
}

function stats(values) {
    return Object.entries(values).map(([name, value]) => {
        const row = create('div', 'stat');
        row.append(create('span', '', name), create('strong', '', value));
        return row;
    });
}
function fileInfo(view) {
    byId('file-summary').replaceChildren(...stats({
        Lines: view.lines, Symbols: view.file.symbols, 'Imported by': view.counts.incoming, Imports: view.counts.outgoing
    }));
    const links = byId('links-panel');
    links.replaceChildren();
    for (const [key, name] of [['outgoing', 'Imports'], ['incoming', 'Imported by']]) {
        const files = view[key];
        links.append(create('h3', '', name + ' · ' + view.counts[key]));
        if (!files.length) { links.append(create('p', '', 'No matching files')); }
        const list = create('div');
        links.append(list);
        appendPages(list, files, file => fileButton(file, 'file-row', () => selectTraceTarget(file.path)));
        if (view.counts[key] > files.length) { links.append(create('p', '', 'Showing first ' + files.length)); }
    }
}

const graphButtons = [...document.querySelectorAll('[data-graph]')];
const views = require('../repositoryViews.cjs').repositoryViews({
    create, host: byId('repository-graph'),
    fetchFolder: (folder, offset) => load(project, 'map', { folder, offset }),
    openFile(path) {
        showGraph('dependencies');
        void choose(path);
    },
    filterLanguage(language) {
        clearTimeout(filterTimeout);
        byId('filter').value = '';
        syncSearchControl();
        byId('language').value = language; syncChoice(byId('language'));
        setExpanded(false);
        setPane('files');
        void refreshList({ resetFolders: true });
    }
});
let graphType;
const network = require('../network.cjs').network({
    search: byId('graph-search'), folder: byId('node-folder'), language: byId('node-language'), find: byId('node-find'),
    announce(message) { byId('graph-announcement').textContent = message; },
    canvas: byId('network-canvas'), status: byId('network-status'),
    open(path) {
        void choose(path).then(ok => {
            if (!ok) { network.select(selected); }
        });
    },
    inspectSelection() { byId('selection-source').click(); },
    updateZoom(percent, min, max) {
        if (graphType !== 'network') { return; }
        byId('zoom-reset').textContent = percent + '%';
        byId('zoom-out').disabled = min;
        byId('zoom-in').disabled = max;
    }
});
function fetchNetwork() { return load(project, 'network', {}); }
byId('graph-help').querySelector('summary').addEventListener('click', event => {
    event.preventDefault();
    byId('graph-help').open = !byId('graph-help').open;
});
byId('mobile-graph-view').addEventListener('change', event => {
    showGraph(event.target.value);
    recordRoute();
});
byId('graph-filters-toggle').addEventListener('click', event => {
    const open = byId('graph-search').classList.toggle('filters-open');
    event.currentTarget.setAttribute('aria-expanded', String(open));
});
function showGraph(type) {
    byId('mobile-graph-view').value = type; syncChoice(byId('mobile-graph-view'));
    graphType = type;
    for (const id of ['mobile-map-summary','mobile-map-results']) { byId(id).hidden = type !== 'network'; }
    document.querySelector('.mobile-map-actions').hidden = type !== 'network';
    views.reset();
    const dependencies = type === 'dependencies';
    if (!dependencies) { dismissTrace(); }
    for (const button of graphButtons) { button.setAttribute('aria-pressed', String(button.dataset.graph === type)); }
    byId('selection-bar').hidden = type !== 'network' || !selected;
    byId('network-view').hidden = type !== 'network';
    byId('recenter').hidden = type !== 'network';
    byId('focus-connections').hidden = type !== 'network';
    byId('zoom-reset').title = type === 'network' ? 'Fit all files' : 'Reset zoom';
    byId('graph-inner').hidden = !dependencies;
    byId('repository-graph').hidden = dependencies;
    byId('diagram-description').hidden = !dependencies;
    byId('trace-imports').hidden = !dependencies;
    for (const id of ['zoom-out', 'zoom-reset', 'zoom-in', 'back']) { byId(id).hidden = !dependencies && type !== 'network'; }
    byId('diagram-frame').scrollTo(0, 0);
    byId('graph-legend').textContent = {
        network: 'Nearer / thicker = stronger connection · Shared connections cluster · Solid → imports · Dashed → imported by', dependencies: '→  Static import', folders: 'Area by file count · Select to explore', languages: 'Select a language to filter files'
    }[type];
    if (type === 'folders') { void views.folder(); }
    if (type === 'languages') { views.languages(currentMap); }
    if (type === 'network') { void network.show(fetchNetwork, () => selected); }
    if (dependencies) { setZoom(zoom); }
}
for (const button of graphButtons) {
    button.addEventListener('click', () => {
        if (graphType === button.dataset.graph) { return; }
        recordActivity('Graph switches', button.textContent.trim());
        showGraph(button.dataset.graph);
        recordRoute();
    });
    byId('default-graph').add(new Option(button.textContent, button.dataset.graph));
}

const defaults = {
    'desktop-scale': '0.9', compactRepositories: false, 'default-graph': 'network', grid: false,
    'font-size': '13', 'line-spacing': '1.85', 'tab-width': '4', numbers: true
};
const defaultAccent = 'mint';
const accentOptions = [...document.querySelectorAll('#settings-page input[name="accent"]')];
function readPreference(key) {
    try { return localStorage.getItem('codemap.ui.' + key); } catch { return null; }
}
function savePreference(key, value) {
    try { localStorage.setItem('codemap.ui.' + key, value); return true; }
    catch { return false; }
}
function applySettings() {
    const root = document.documentElement;
    root.dataset.accent = accentOptions.find(option => option.checked).value;
    root.style.setProperty('--desktop-scale', byId('desktop-scale').value);
    repositoryLayout(byId('compactRepositories').checked);
    byId('source').style.lineHeight = byId('line-spacing').value;
    byId('source').style.tabSize = byId('tab-width').value;
    byId('source').style.fontSize = byId('font-size').value + 'px';
    byId('source').classList.toggle('no-numbers', !byId('numbers').checked);
    byId('diagram-frame').classList.toggle('no-grid', !byId('grid').checked);
}
function preferences(reset = false) {
    const accent = reset ? defaultAccent : readPreference('accent');
    (accentOptions.find(option => option.value === accent) || accentOptions.find(option => option.value === defaultAccent)).checked = true;
    if (reset) { savePreference('accent', defaultAccent); }
    for (const [id, fallback] of Object.entries(defaults)) {
        const control = byId(id);
        const value = reset ? null : readPreference(id);
        if (control.type === 'checkbox') { control.checked = value === null ? fallback : value === 'true'; }
        else { control.value = [...control.options].some(o => o.value === value) ? value : fallback; syncChoice(control); }
        if (reset) { savePreference(id, fallback); }
    }
    applySettings();
}
preferences();
byId('settings-page').addEventListener('change', event => {
    const control = event.target;
    const key = control.type === 'radio' ? control.name : control.id;
    if (!Object.hasOwn(defaults, key) && key !== 'accent') { return; }
    if (!savePreference(key, control.type === 'checkbox' ? control.checked : control.value)) {
        announce('Preferences could not be saved in this browser.', 'warning');
    }
    applySettings();
});
const resetWidths = require('../panelSizes.cjs')(byId('workspace'), document.querySelectorAll('.resize-handle'), readPreference, savePreference);
byId('restore-settings').addEventListener('click', () => { preferences(true); resetWidths(); });

const account = byId('account');
const recentFiles = new Map();
const sidebar = byId('sidebar');
const projectBar = document.querySelector('.project-bar');
const mobile = matchMedia('(max-width: 730px)');
function syncMobileNavigation() {
    const inWorkspace = !byId('workspace').hidden && byId('account').hidden;
    byId('project-nav').hidden = !project;
    document.querySelector('.panes').hidden = !project;
    for (const button of panes) { button.setAttribute('aria-pressed', String(inWorkspace && button.dataset.pane === byId('workspace').dataset.pane)); }
    byId('mobile-projects').setAttribute('aria-pressed', String(!inWorkspace));
}
byId('mobile-projects').addEventListener('click', () => byId('dashboard').click());
const mobileParts = [
    ['graph-search', 'mobile-search-slot'], ['graph-matches', 'mobile-map-results'],
    ['graph-summary', 'mobile-map-summary'], ['selection-trace', 'mobile-file-slot']
].map(([id, slot]) => {
    const node = byId(id), marker = document.createComment(id);
    node.before(marker);
    return { node, marker, slot: byId(slot) };
});
const desktopGraphInstructions = byId('graph-instructions').textContent;
const assistance = document.querySelector('.graph-assistance');
const assistanceMarker = document.createComment('graph-assistance');
assistance.before(assistanceMarker);
function mobileLayout() {
    for (const dialog of document.querySelectorAll('.mobile-sheet')) { if (dialog.open) { dialog.close(); } }
    for (const part of mobileParts) {
        if (mobile.matches) { part.slot.append(part.node); }
        else { part.marker.after(part.node); }
    }
    if (mobile.matches) { byId('mobile-map-slot').append(assistance); }
    else { assistanceMarker.after(assistance); }
    updateWelcome();
    byId('reset-network').replaceChildren(mobile.matches ? 'Reset' : uiIcon('close'));
    byId('graph-instructions').textContent = mobile.matches ? 'Tap a file, then Open code. Pinch with two fingers to zoom and drag the background to pan. Solid arrows show imports; dashed arrows show files importing the selection. Browse files gives you a searchable list.' : desktopGraphInstructions;
}
mobileLayout();
mobile.addEventListener('change', mobileLayout);
for (const button of document.querySelectorAll('[data-close-sheet]')) { button.onclick = () => byId(button.dataset.closeSheet).close(); }
byId('mobile-map-search').onclick = () => {
    byId('mobile-search-slot').append(byId('graph-matches'));
    byId('mobile-search-sheet').showModal();
    byId('node-find').focus();
};
byId('mobile-search-sheet').addEventListener('close', () => {
    if (mobile.matches) { byId('mobile-map-results').append(byId('graph-matches')); }
});
byId('graph-search').addEventListener('submit', () => {
    if (mobile.matches && /^\d+ of /.test(byId('graph-match-count').textContent) && !byId('graph-matches').hidden) {
        byId('mobile-search-sheet').close();
    }
});
byId('mobile-match-clear').onclick = () => {
    byId('node-find').value = '';
    byId('node-find').dispatchEvent(new Event('input'));
};
byId('mobile-search-apply').onclick = () => {
    if (byId('node-find').value.trim()) { byId('graph-search').requestSubmit(); }
    else { byId('mobile-search-sheet').close(); }
};
byId('mobile-map-options').onclick = () => byId('mobile-map-sheet').showModal();
byId('browse-graph').addEventListener('click', () => byId('mobile-map-sheet').close(), true);
byId('mobile-file-actions').onclick = () => {
    byId('mobile-file-path').textContent = selected || 'No file selected';
    byId('mobile-file-counts').textContent = byId('selection-counts').textContent;
    byId('mobile-file-sheet').showModal();
};
byId('selection-trace').addEventListener('click', () => byId('mobile-file-sheet').close(), true);
byId('mobile-file-dependencies').onclick = () => {
    byId('mobile-file-sheet').close(); setPane('diagram'); showGraph('dependencies'); recordRoute();
};
byId('mobile-file-copy').onclick = () => { byId('mobile-file-sheet').close(); if (selected) { void copy(selected); } };
let viewportWidth = innerWidth, expandedHeight = innerHeight;
function viewportSize() {
    const viewport = window.visualViewport;
    const height = viewport?.height || innerHeight;
    document.documentElement.style.setProperty('--app-height', height + 'px');
    if (viewportWidth !== innerWidth) { viewportWidth = innerWidth; expandedHeight = height; }
    expandedHeight = Math.max(expandedHeight, height);
    const editing = document.activeElement?.matches('input,textarea,[contenteditable=true]');
    document.documentElement.style.setProperty('--keyboard-inset', Math.max(0,innerHeight-height-(viewport?.offsetTop || 0)) + 'px');
    document.body.classList.toggle('keyboard-open', mobile.matches && editing && expandedHeight - height > 120);
}
window.visualViewport?.addEventListener('resize', viewportSize);
window.addEventListener('resize', viewportSize);
document.addEventListener('focusout', () => requestAnimationFrame(viewportSize));
viewportSize();
let connectionPageRequest = 0;
function drawer(open) {
    document.body.classList.toggle('menu-open', open);
    byId('menu-open').setAttribute('aria-expanded', String(open));
    for (const el of document.querySelectorAll('main, .mobile-head, .panes')) { el.inert = open; }
    if (open) { byId('toggle-nav').focus(); }
    else if (mobile.matches && sidebar.contains(document.activeElement)) { byId('menu-open').focus(); }
}
// The desktop library combines project navigation and the explorer. Return the
// original controls to their mobile slots when switching panes or leaving the map.
const wide = matchMedia('(min-width: 1081px)');
const workspace = byId('workspace');
const library = create('div', 'library');
const explorer = document.querySelector('.files');
const sidebarSlot = document.createComment('navigation');
sidebar.before(sidebarSlot);
const filesSlot = document.createComment('files');
explorer.before(filesSlot);
const inspector = document.querySelector('.inspector');
function toggleInspector(visible) {
    workspace.classList.toggle('inspector-closed', !visible);
    byId('show-inspector').hidden = visible;
}
byId('hide-inspector').onclick = () => {
    toggleInspector(false);
    byId('show-inspector').focus();
};
byId('show-inspector').onclick = () => {
    toggleInspector(true);
    inspector.querySelector('[aria-selected=true]').focus();
};
function positionLibrary() {
    const back = byId('account-close');
    if (mobile.matches) { document.querySelector('.page-return').append(back); }
    else { byId('page-context').after(back); }
    const dock = wide.matches && !workspace.hidden && account.hidden;
    const connect = byId('connect');
    if (!mobile.matches) {
        if (connect.parentElement !== byId('repo-access')) { byId('repo-access').append(connect); }
    } else if (connect.parentElement !== sidebar) { byId('account-access').before(connect); }
    if (!dock) { account.before(projectBar); }
    if (dock === library.isConnected) { return; }
    if (dock) {
        workspace.prepend(library, projectBar);
        library.append(sidebar, explorer);
    } else {
        sidebarSlot.after(sidebar);
        filesSlot.after(explorer);

        library.remove();
    }
}
const libraryObserver = new MutationObserver(positionLibrary);
for (const page of [workspace, account]) { libraryObserver.observe(page, { attributes:true, attributeFilter:['hidden'] }); }
wide.addEventListener('change', () => { positionLibrary(); sizeSidebar(); toggleInspector(true); });
positionLibrary();

function sizeSidebar(preference = readPreference('mapSidebar')) {
    drawer(false);
    const compact = !mobile.matches && (preference ?? (wide.matches ? 'full' : 'small')) === 'small';
    document.body.classList.toggle('compact-nav', compact);
    const button = byId('toggle-nav');
    button.title = mobile.matches ? 'Close navigation' : compact ? 'Expand sidebar' : 'Collapse sidebar';
    button.setAttribute('aria-label', button.title);
    button.replaceChildren(uiIcon(mobile.matches ? 'close' : 'panel'));
    button.setAttribute('aria-expanded', String(!compact));
}
sizeSidebar();
mobile.addEventListener('change', () => { positionLibrary(); sizeSidebar(); });
byId('toggle-nav').addEventListener('click', () => {
    if (mobile.matches) { drawer(false); return; }
    const preference = document.body.classList.contains('compact-nav') ? 'full' : 'small';
    savePreference('mapSidebar', preference);
    sizeSidebar(preference);
    if (wide.matches && preference === 'full' && !workspace.hidden && account.hidden) { byId('filter').focus(); }
});
byId('menu-open').addEventListener('click', () => drawer(true));
byId('nav-shade').addEventListener('click', () => drawer(false));
sidebar.addEventListener('click', event => {
    if (event.target.closest('button:not(#toggle-nav)')) { drawer(false); }
}, true);
function activeNav(button) {
    for (const item of sidebar.querySelectorAll('[aria-current]')) { item.removeAttribute('aria-current'); }
    button.setAttribute('aria-current', 'page');
    byId('page-context').replaceChildren(button.querySelector('svg').cloneNode(true), button.title);
    byId('mobile-title').textContent = button.id === 'project-nav' ? byId('project-name').textContent : mobile.matches && button.id === 'dashboard' ? 'Projects' : button.title;
}
function closePage() {
    account.hidden = true;
    connectionPageRequest++;
    const dashboard = byId('workspace').hidden;
    activeNav(byId(dashboard ? 'dashboard' : 'project-nav'));
    syncMobileNavigation();
    if (!dashboard) { requestAnimationFrame(drawEdges); }
}
byId('project-nav').addEventListener('click', () => {
    if (!project) { return; }
    const returning = workspace.hidden;
    showWorkbench();
    if (returning) { showGraph(graphType || 'network'); }
    recordRoute();
});
function showRecent() {
    const query = byId('recent-filter').value.trim().toLowerCase();
    const rows = [...recentFiles.values()].reverse().filter(({file}) => file.path.toLowerCase().includes(query)).map(({file, line}) =>
        fileButton(file, 'file-row', () => {
            showWorkbench();
            setExpanded(false);
            setPane('inspector');
            inspect(byId('code-tab'));
            if (graphType !== 'network') { showGraph('dependencies'); }
            void choose(file.path, line);
        }));
    byId('recent-list').replaceChildren(...rows);
    byId('recent-message').textContent = rows.length ? 'Recently viewed in ' + byId('project-name').textContent :
        byId('workspace').hidden ? 'Open a project to view its recent files.' : 'No recent files in this project.';
    if (query && !rows.length) { byId('recent-message').textContent = 'No files match this search.'; }
    byId('recent-clear').hidden = byId('recent-filter').hidden = !recentFiles.size;
}
byId('recent-filter').addEventListener('input', showRecent);
byId('recent-clear').addEventListener('click', () => { byId('recent-filter').value = ''; recentFiles.clear(); showRecent(); });
byId('connection-manage').addEventListener('click', () => byId('connect').click());
const connectionFilter = byId('connection-filter');
connectionFilter.oninput = () => {
    const query = connectionFilter.value.toLowerCase().trim();
    let visible = 0;
    for (const row of byId('connection-list').children) {
        row.hidden = !row.querySelector('strong').textContent.toLowerCase().includes(query);
        if (!row.hidden) { visible++; }
    }
    byId('connection-status').textContent = visible ? '' : 'No repositories match this filter.';
};
async function connectionsPage() {
    connectionFilter.hidden = true;
    connectionFilter.value = '';
    const request = ++connectionPageRequest;
    const list = byId('connection-list');
    const message = byId('connection-status');
    list.replaceChildren();
    byId('connection-verified').textContent = '';
    if (project && !project.github) {
        const row = create('div', 'setting');
        const setup = create('button', 'primary', 'Set up agent');
        setup.onclick = () => byId('agents').click();
        row.append(create('strong', '', project.name || project.id), setup);
        list.append(row);
        message.textContent = 'Your workspace token grants full access, including shared memory changes. Use it as the Bearer credential only in a trusted MCP client.';
        try {
            const data = await load(project, 'pilot', {});
            if (request !== connectionPageRequest) { return; }
            feedback(byId('connection-verified'), data.agentVerifiedAt ? 'Context request verified ' + new Date(data.agentVerifiedAt).toLocaleString() :
                'Waiting for the first codemap_context request. After connecting your agent, return here to verify.', data.agentVerifiedAt ? 'success' : 'progress');
        } catch (error) { if (request === connectionPageRequest) { message.textContent = error.message; } }
        return;
    }
    message.textContent = githubLogin ? 'Loading repositories…' : 'Connect a repository to configure an agent.';
    if (!githubLogin) { return; }
    try {
        const { repositories } = await github('dashboard');
        if (request !== connectionPageRequest) { return; }
        connectionFilter.hidden = repositories.length < 2;
        message.textContent = repositories.length ? '' : 'No connected repositories yet.';
        for (const repo of repositories) {
            const row = create('div', 'setting');
            const manage = create('button', 'quiet', 'Manage');
            manage.addEventListener('click', () => void openAgentConnections(repo));
            const identity = create('div');
            identity.append(create('strong', '', repo.repository), create('p', '', repo.admin ? 'Admin · Can grant memory writes' : 'Read-only access'));
            manage.setAttribute('aria-label', 'Manage ' + repo.repository);
            row.append(uiIcon('repo'), identity, manage);
            list.append(row);
        }
    } catch (error) { if (request === connectionPageRequest) { message.textContent = error.message; } }
}

function profile() {
    const name = readPreference('name.' + profileKey()) || '';
    byId('display-name').value = name;
    byId('profile-login').textContent = name || appSession.user?.name || githubLogin || 'Guest';
    byId('profile-signin').href = byId('home-sign-in').href;
    byId('profile-signin').hidden = !!githubLogin || !githubEnabled;
    if (appSession.enabled) {
        byId('profile-signin').href = accountSignInPath(); byId('profile-signin').textContent = 'Sign in';
        byId('profile-signin').hidden = !!appSession.user;
    }
    byId('profile-manage').hidden = appSession.enabled ? !appSession.user || !githubEnabled : !githubLogin && githubEnabled;
    byId('profile-manage').textContent = !githubEnabled ? 'Connect workspace' : githubNeedsReconnect ?
        'Reconnect GitHub' : githubConnectedLogin ? 'Manage GitHub' : 'Connect GitHub';
    byId('profile-github-disconnect').hidden = !githubConnectedLogin && !githubLogin;
    byId('profile-description').textContent = githubConnectedLogin || githubLogin ?
        (githubNeedsReconnect ? 'Reconnect GitHub @' : 'GitHub connected as @') + (githubConnectedLogin || githubLogin) :
        githubEnabled ? 'GitHub not connected. Connect to choose your repositories.' : 'This server uses local workspace credentials.';
    byId('profile-signout').hidden = !appSession.enabled || !appSession.user;
    const label = name || appSession.user?.name || githubLogin;
    byId('avatar').textContent = label ? label.trim().split(/\s+/).slice(0, 2).map(word => [...word][0]).join('').toUpperCase() : 'G';
}
function usage() {
    byId('metrics').replaceChildren(...stats(activity));
    const log = byId('activity-log');
    log.replaceChildren(...activityLog.map(({ type, detail, time }) => {
        const row = create('div', 'activity-entry');
        row.append(uiIcon({ 'File opens': 'code', 'Graph switches': 'graph', 'Import traces': 'path' }[type]),
            create('span', '', detail), create('time', '', time));
        row.title = type + ' · ' + detail;
        return row;
    }));
    if (!activityLog.length) { log.append(create('p', '', 'Open a file, switch graphs or trace an import to see activity here.')); }
}
function contextRail() {
    const summary = byId('context-summary');
    const links = byId('context-links');
    const active = project && currentMap;
    byId('context-heading').textContent = active ? 'Open repository' : 'Repositories';
    summary.replaceChildren();
    links.replaceChildren();
    const link = (label, icon, action) => {
        const button = create('button', 'rail-link');
        button.append(uiIcon(icon), create('span', '', label), uiIcon('arrow'));
        button.onclick = action;
        links.append(button);
    };
    if (active) {
        summary.append(create('strong', '', byId('project-name').textContent), ...stats({
            'Indexed files': currentMap.total, 'Static imports': currentMap.edges, Languages: Object.keys(currentMap.counts).length
        }));
        link('Open graph', 'graph', () => byId('project-nav').click());
        link('Browse agent memory', 'book', openMemory);
    } else {
        if (byId('project-picker').hidden && byId('connections-page').hidden) {
            for (const repo of dashboardRepos.slice(0, 6)) {
                link(repo.repository, 'book', () => { byId('dashboard').click(); void reopenWorkspace(repo.id); });
            }
        } else {
            byId('context-heading').textContent = 'Workspace overview';
            summary.append(...stats({ Repositories: dashboardRepos.length,
                'Up to date': dashboardRepos.filter(repo => repo.state === 'ready').length }));
        }
        link('View dashboard', 'grid', () => byId('dashboard').click());
    }
}
byId('picker-connect').onclick = () => byId('connect').click();
function renderPicker() {
    const catalog = !byId('pilot-page').hidden;
    byId('picker-intro').textContent = catalog ? 'Select a repository to manage services, owners and workflows.' :
        'Select a repository to start browsing files. History lasts for this tab.';
    const list = byId('picker-list');
    const status = byId('picker-status');
    const focused = list.contains(document.activeElement);
    if (!focused) {
        list.replaceChildren(...dashboardRepos.map(repo => {
            const button = create('button', 'rail-link');
            button.append(uiIcon('repo'), create('span', '', repo.repository), uiIcon('arrow'));
            button.onclick = async () => {
                if (!catalog) { byId('dashboard').click(); await reopenWorkspace(repo.id); return; }
                status.textContent = 'Opening repository…';
                const attempt = ++connectAttempt;
                const current = () => attempt === connectAttempt && !account.hidden && !byId('pilot-page').hidden;
                try {
                    const result = await loadWorkspace(repo.id, current, text => { if (current()) { status.textContent = text; } });
                    if (result && current()) {
                        showProject(result.active, result.map);
                        accountPage('pilot');
                        recordRoute('pilot');
                    }
                } catch (error) { if (current()) { status.textContent = error.message; } }
            };
            return button;
        }));
    }
    if (!dashboardRepos.length) {
        status.textContent = byId('dashboard-message').textContent || 'Connect a repository to get started.';
    } else if (!focused) { status.textContent = ''; }
    contextRail();
}
function accountPage(page) {
    if (['profile', 'shortcuts'].includes(page)) { page = 'settings'; }
    connectionPageRequest++;
    for (const button of sidebar.querySelectorAll('[data-page]')) {
        const active = button.dataset.page === page;
        if (active) { activeNav(button); }
        byId(button.dataset.page + '-page').hidden = !active;
        if (active) { byId('account-heading').textContent = button.title; }
    }
    byId('profile-message').textContent = '';
    const picker = !project && (page === 'pilot' || page === 'recent');
    byId('project-picker').hidden = !picker;
    if (page === 'settings') { profile(); if (appSession.user) { void showBilling(); } }
    if (page === 'usage') { usage(); }
    if (page === 'recent') { byId('recent-filter').value = ''; showRecent(); }
    if (page === 'connections') { void connectionsPage(); }
    if (page === 'pilot' && !picker) { void pilotUI.show(); }
    account.hidden = false;
    syncMobileNavigation();
    const back = byId('account-close');
    back.querySelector('span').textContent = workspace.hidden ? 'Dashboard' : 'Back to workspace';
    back.title = workspace.hidden ? 'Back to dashboard' : 'Back to workspace';
    back.setAttribute('aria-label', back.title);
    account.scrollTop = 0;
    if (picker) { renderPicker(); }
    else if (page !== 'settings') { contextRail(); }
    byId('account-heading').focus();
}
for (const button of document.querySelectorAll('[data-page]')) {
    button.addEventListener('click', () => { accountPage(button.dataset.page); recordRoute(button.dataset.page); });
}
byId('account-close').addEventListener('click', () => { closePage(); recordRoute(); });
byId('profile-manage').addEventListener('click', () => { byId('connect').click(); });
byId('profile-form').addEventListener('submit', event => {
    event.preventDefault();
    const saved = savePreference('name.' + profileKey(), byId('display-name').value.trim());
    feedback(byId('profile-message'), saved ? 'Saved in this browser.' : 'Browser storage unavailable.', saved ? 'success' : 'error');
    if (saved) { profile(); }
});
byId('reset-usage').addEventListener('click', () => {
    activityLog.length = 0;
    for (const key of Object.keys(activity)) { activity[key] = 0; }
    usage();
});

const showBilling = require('./billing.cjs')({ byId, create, enhanceChoice, requestJson, feedback, uiIcon });
byId('billing-dismiss').onclick = () => byId('billing-confirm').close();
byId('billing-accept').onclick = () => byId('billing-confirm').close('confirmed');
const pilotUI = require('./pilot-ui.cjs')({
    accountBilling: () => {
        if (!appSession.user) { return false; }
        accountPage('settings'); recordRoute('settings');
        byId('account-billing').scrollIntoView({ block: 'center' });
        return true;
    },  byId, create, enhanceChoice, getProject: () => project, requestJson,
    connect: () => byId('connect').click(), agents: () => accountPage('connections'),
    explore: async () => {
        const active = project;
        const data = await load(active, 'network', {});
        if (project !== active) { return; }
        const script = /\.[cm]?[jt]sx?$/i;
        const target = selected && script.test(selected) ? selected : data.paths.find(path => script.test(path));
        showWorkbench();
        if (!target) { setPane('files'); announce('Change impact supports JavaScript and TypeScript. Browse files to inspect other languages.'); return; }
        await choose(target); setPane('inspector'); byId('details-tab').click(); byId('impact').click(); recordRoute();
    } });
new ResizeObserver(drawEdges).observe(byId('graph-inner'));
showHome();
if (['signed-in', 'signin-error', 'installed'].includes(githubResult)) {
    locationUrl.searchParams.delete('github');
    window.history.replaceState(null, '', locationUrl);
    if (!workspaceIdPattern.test(locationUrl.searchParams.get('repo') ?? '')) { connection.showModal(); }
}
void loadGitHub(githubResult === 'signin-error' ? 'GitHub sign-in did not finish. Try again.' : '', true).then(() => { if (!githubResult) { void restoreRoute(); } });
