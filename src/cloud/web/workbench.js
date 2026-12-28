const { agentSetupPrompt } = require('./agentSetup.cjs');
'use strict';

const byId = id => document.getElementById(id);
const demo = [
    { path: 'app/checkout.py', language: 'Python', imports: ['app/orders.py', 'app/pricing.py', 'app/inventory.py', 'app/validation.py'],
        symbols: [{ name: 'checkout', start: 7 }, { name: 'preview', start: 16 }],
        code: `from .orders import Order
from .pricing import total_for
from .inventory import reserve
from .validation import validate


def checkout(cart):
    '''Create an order from a cart.'''
    validate(cart)
    total = total_for(cart.items)
    for item in cart.items:
        reserve(item)
    return Order(cart.customer_id, total)


def preview(cart):
    validate(cart)
    return total_for(cart.items)
` },
    { path: 'app/inventory.py', language: 'Python', imports: [], symbols: [{ name: 'reserve', start: 1 }],
        code: 'def reserve(item):\n    item.stock -= item.quantity\n' },
    { path: 'app/validation.py', language: 'Python', imports: [], symbols: [{ name: 'validate', start: 1 }],
        code: 'def validate(cart):\n    if not cart.items:\n        raise ValueError("Empty cart")\n' },
    { path: 'app/api.py', language: 'Python', imports: ['app/checkout.py'], symbols: [{ name: 'quote', start: 4 }],
        code: 'from .checkout import preview\n\n\ndef quote(cart):\n    return preview(cart)\n' },
    { path: 'jobs/process.py', language: 'Python', imports: ['app/checkout.py'], symbols: [{ name: 'process', start: 4 }],
        code: 'from app.checkout import checkout\n\n\ndef process(carts):\n    return [checkout(cart) for cart in carts]\n' },
    { path: 'app/orders.py', language: 'Python', imports: [], symbols: [{ name: 'Order', start: 5 }],
        code: 'from dataclasses import dataclass\n\n\n@dataclass\nclass Order:\n    customer_id: str\n    total: int\n' },
    { path: 'app/pricing.py', language: 'Python', imports: [], symbols: [{ name: 'total_for', start: 1 }],
        code: 'def total_for(items):\n    return sum(item.price * item.quantity for item in items)\n' },
    { path: 'app/routes.py', language: 'Python', imports: ['app/checkout.py'], symbols: [{ name: 'submit_order', start: 4 }],
        code: 'from .checkout import checkout\n\n\ndef submit_order(cart):\n    return checkout(cart)\n' },
    { path: 'tests/test_checkout.py', language: 'Python', imports: ['app/checkout.py'], symbols: [{ name: 'test_checkout', start: 4 }],
        code: 'from app.checkout import checkout\n\n\ndef test_checkout(example_cart):\n    assert checkout(example_cart).total == 1200\n' },
    { path: 'worker/main.go', language: 'Go', imports: ['worker/queue/queue.go'], symbols: [{ name: 'main', start: 5 }],
        code: 'package main\n\nimport "example.com/worker/queue"\n\nfunc main() { queue.Start() }\n' },
    { path: 'worker/queue/queue.go', language: 'Go', imports: [], symbols: [{ name: 'Start', start: 3 }],
        code: 'package queue\n\nfunc Start() {}\n' },
    { path: 'client/OrderClient.java', language: 'Java', imports: ['client/Order.java'], symbols: [{ name: 'OrderClient', start: 5 }],
        code: 'package example.client;\n\nimport example.client.Order;\n\npublic class OrderClient {\n    public Order getOrder() { return new Order(1200); }\n}\n' },
    { path: 'client/Order.java', language: 'Java', imports: [], symbols: [{ name: 'Order', start: 3 }],
        code: 'package example.client;\n\npublic record Order(int total) {}\n' },
    { path: 'README.md', language: 'Markdown', imports: [], symbols: [{ name: 'Checkout example', start: 1 }],
        code: '# Checkout example\n\nThe checkout service prices shopping carts. The worker and client show other languages in this repository.\n' }
];

const sampleFiles = new Map(demo.map(file => [file.path, file]));
const summarize = file => ({ path: file.path, language: file.language, symbols: file.symbols.length });
const basename = file => file.split('/').at(-1);
const directoryOf = file => file.substring(0, file.lastIndexOf('/'));
const pathOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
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

function announce(message) {
    const notice = byId('notice');
    notice.textContent = message;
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
    if (active === project && currentMap?.revision && resource !== 'status') {
        query = { ...query, revision: currentMap.revision };
    }
    try { return await requestJson(`/workspaces/${active.id}/${resource}`, query, { headers }); }
    catch (error) {
        if (active === project && error.status === 409) {
            byId('stale-index').hidden = false;
            announce(error.message);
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

function demoMap(query, language, location = '') {
    const term = query.toLowerCase();
    const prefix = term || !location ? '' : `${location}/`;
    const filtered = demo.filter(file => file.path.startsWith(prefix) && (!language || file.language === language) &&
        (file.path.toLowerCase().includes(term) || file.symbols.some(symbol => symbol.name.toLowerCase().includes(term))));
    const counts = {};
    for (const file of demo) { counts[file.language] = (counts[file.language] ?? 0) + 1; }
    const map = { total: demo.length, edges: demo.reduce((count, file) => count + file.imports.length, 0), counts, matches: filtered.length,
        entry: filtered[0]?.path };
    if (term) { return { ...map, files: filtered.map(summarize) }; }
    const children = new Map();
    const leaves = [];
    for (const file of filtered) {
        const separator = file.path.indexOf('/', prefix.length);
        if (separator === -1) { leaves.push(summarize(file)); }
        else {
            const child = file.path.slice(0, separator);
            children.set(child, (children.get(child) ?? 0) + 1);
        }
    }
    return { ...map, files: leaves.sort((a, b) => pathOrder.compare(a.path, b.path)),
        directories: [...children].sort(([a], [b]) => pathOrder.compare(a, b)).map(([path, count]) => ({ path, count })) };
}

function demoFile(file, line) {
    const chosen = sampleFiles.get(file);
    const incoming = demo.filter(other => other.imports.includes(file)).map(summarize);
    const outgoing = chosen.imports.map(target => summarize(sampleFiles.get(target)));
    const lines = chosen.code.trimEnd().split('\n');
    return { file: summarize(chosen), declarations: chosen.symbols, incoming, outgoing, lines: lines.length, start: line, end: lines.length,
        counts: { incoming: incoming.length, outgoing: outgoing.length },
        source: lines.slice(line - 1).map((text, i) => `${i + line}: ${text}`).join('\n') };
}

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
    const language = byId('language').value;
    const pending = (async () => {
        try {
            const map = await (active ? load(active, 'map', { folder: path, language, offset: append ? previous.next : 0 }) : demoMap('', language, path));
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
    byId('language').value = '';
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
    currentMap = map;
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
        footer.append(create('div', '', unsupported + ' unsupported · ' + oversized + ' oversized · ' + (map.skipped - oversized) + ' other skipped'),
            create('div', '', map.importCoverage ? map.importCoverage.unresolvedInternal + ' unresolved relative imports · ' +
                map.importCoverage.externalBuiltins + ' Node built-ins · ' + map.importCoverage.unclassified + ' unclassified imports' :
                unresolved + ' unresolved imports (incl. external)'));
        const details = create('button', 'quiet', 'Index coverage');
        if (map.unsupportedSources) { project.unsupportedSources = map.unsupportedSources; }
        details.onclick = () => {
            byId('coverage-summary').textContent = map.total + ' indexed · ' + unsupported + ' unsupported · ' +
                map.skipped + ' skipped · ' + unresolved + ' unresolved imports';
            const list = byId('unsupported-list');
            list.replaceChildren();
            const paths = project.unsupportedSources ?? [];
            appendPages(list, paths, file => create('li', '', file));
            if (!paths.length) { list.append(create('li', '', 'No additional source filenames to display.')); }
            byId('coverage-details').showModal();
        };
        footer.append(details);
        if (map.checkedAt) { footer.append(create('div', '', 'Index checked ' + new Date(map.checkedAt).toLocaleTimeString())); }
        if (map.revision) { footer.append(create('div', '', 'Revision ' + map.revision)); }
        if (project) {
            const setup = create('button', 'quiet', 'Services and setup');
            setup.onclick = () => { accountPage('pilot'); recordRoute('pilot'); };
            footer.append(setup);
        }
    }
    const filtering = !!(byId('filter').value.trim() || current);
    byId('file-message').textContent = map.matches ? '' : (filtering ? 'No files match these filters.' : 'No indexed files here.');
    renderFiles();
}

async function refreshList({ append = false, resetFolders = false } = {}) {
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
        const map = project ? await load(project, 'map', filters) : demoMap(query, language);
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
            button.addEventListener('click', () => { show(amount + 80); lane.querySelector('.graph-node:last-of-type')?.focus(); });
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
        const close = create('button', '', '×');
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
    byId('selection-counts').textContent = `Imports ${view.counts.outgoing} · Imported by ${view.counts.incoming}`;
    for (const row of byId('file-list').querySelectorAll('[data-path]')) {
        if (row.dataset.path === selected) { row.setAttribute('aria-current', 'true'); }
        else { row.removeAttribute('aria-current'); }
    }
    byId('file-location').disabled = false;
    byId('trace-imports').disabled = !project && typeof CodeMapImportPath === 'undefined';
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
    activity['Import traces']++;
    const request = ++traceRequest;
    const status = byId('trace-status');
    status.textContent = `Tracing imports from ${basename(from)} to ${basename(file)}…`;
    try {
        let result;
        if (project) { result = await load(project, 'trace', { from, to: file }); }
        else {
            const chain = CodeMapImportPath.findImportPath(path => sampleFiles.get(path)?.imports ?? [], from, file);
            result = { steps: chain?.map(path => ({ path })), maxHops: CodeMapImportPath.maxImportHops };
        }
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
        if (request === traceRequest) { status.textContent = error.message; announce(error.message); }
    }
}

async function choose(file, line, remember = true, symbol, paging) {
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
        const view = project ? await load(project, 'file', { path: file, line }) : demoFile(file, line);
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
        if (remember && file !== selected) { activity['File opens']++; }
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
            announce(error.message);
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
    byId('repo-title').textContent = active?.name ?? active?.id ?? 'checkout-service';
    byId('switch-project').title = byId('repo-title').textContent + ' · Open repository dashboard';
    byId('repo-mode').textContent = !active ? 'Sample project' : active.github ? 'GitHub' : 'Workspace';
    byId('stale-index').hidden = true;
    network.reset();
    setExpanded(false);
    setZoom(100);
    setPane('diagram');
    recentFiles.clear();
    project = active;
    showWorkbench();
    if (active?.github) { rememberWorkspace(active.id); }
    history = [];
    openFiles.clear();
    dismissTrace();
    clearSelection();
    renderTabs();
    expandedFolders.clear();
    branches = new Map();
    mapRequest++;
    clearTimeout(filterTimeout);
    byId('project-name').textContent = project?.name ?? project?.id ?? 'Sample project';
    byId('project-name').title = byId('project-name').textContent;
    byId('mobile-title').textContent = byId('project-name').textContent;
    byId('refresh').hidden = !project;
    byId('agents').hidden = !project || !!project.github;
    byId('filter').value = '';
    syncSearchControl();
    byId('language').value = '';
    byId('file-scroll').scrollTop = 0;
    byId('more').disabled = false;
    byId('diagram-description').textContent = map.entry ? 'Select a file to follow its imports.' : 'This workspace has no indexed files.';
    if (!active && map.entry) {
        for (const path of ['app', 'tests']) { expandedFolders.add(path); }
    }
    updateMap(map, false);
    inspect(byId('code-tab'));
    showGraph(byId('default-graph').value);
    if (map.entry) { void choose(preferred || map.entry, 1, false); }
}

async function copy(value, fallback) {
    try { await navigator.clipboard.writeText(value); announce('Copied to clipboard.'); }
    catch {
        fallback?.select();
        announce(fallback ? 'Select and copy the highlighted value.' : 'Copy the path from the file details.');
    }
}

const connection = byId('connect-dialog');
let connectAttempt = 0;
let githubView = 0;
let repoList = 0;
let githubEnabled = false;
let nextInstallation;
let nextRepo;
let repositories = [];
const locationUrl = new URL(window.location.href);
const githubResult = locationUrl.searchParams.get('github');
const workspaceIdPattern = /^gh-\d{1,16}-\d{1,16}$/;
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
    byId('profile-provider').hidden = false;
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
    } catch (error) { announce(error.message); button.disabled = false; }
}
byId('profile-signout').addEventListener('click', signOutAccount);

function showHome() {
    byId('web-home').hidden = false;
    byId('workspace').hidden = true;
    byId('workspace-name').hidden = true;
    closePage();
    byId('agents').hidden = true;
}

function showWorkbench() {
    byId('web-home').hidden = true;
    byId('workspace').hidden = false;
    byId('workspace-name').hidden = false;
    closePage();
}

function recordRoute(page, replace = false) {
    const url = new URL('/', location.origin);
    const query = url.searchParams;
    if (byId('workspace').hidden) { query.set('view', 'dashboard'); }
    else {
        if (project?.github) { query.set('repo', project.id); }
        else if (project) { query.set('workspace', project.id); }
        else { query.set('view', 'sample'); }
        if (graphType) { query.set('graph', graphType); }
        if (selected) { query.set('file', selected); }
        if (matchMedia('(max-width: 1080px)').matches) { query.set('panel', byId('workspace').dataset.pane || 'diagram'); }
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
    if (view === 'dashboard' || (!view && !repo && !manual && githubLogin)) {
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
    } else if (!manual && (project || byId('workspace').hidden)) {
        showProject(undefined, demoMap('', ''));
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
    if (!byId('workspace').hidden && ['diagram','files','inspector'].includes(panel)) { setPane(panel); }
    const requestedPage = query.get('page');
    const page = ['profile', 'shortcuts'].includes(requestedPage) ? 'settings' : requestedPage;
    if (requestedPage === 'shortcuts') { document.querySelector('.settings-shortcuts').open = true; }
    if (page && [...sidebar.querySelectorAll('[data-page]')].some(button => button.dataset.page === page)) { accountPage(page); }
}
window.addEventListener('popstate', () => {
    if (mobile.matches) { for (const dialog of document.querySelectorAll('dialog[open]')) { dialog.close(); } }
    void restoreRoute();
});

function lastWorkspace() {
    if (!githubLogin) { return; }
    try {
        const id = localStorage.getItem(`codemap.last-workspace.${githubLogin}`);
        return id && workspaceIdPattern.test(id) ? id : undefined;
    } catch { return; }
}

function rememberWorkspace(id) {
    try { if (githubLogin) { localStorage.setItem(`codemap.last-workspace.${githubLogin}`, id); } } catch { /* Browser storage is optional. */ }
}

const welcomeIntro = byId('home-intro').textContent;
function updateHome(session) {
    const signIn = githubSignInPath();
    for (const id of ['home-sign-in', 'github-sign-in']) { byId(id).href = signIn; }
    byId('home-sign-in').hidden = !!session.login;
    byId('home-repositories').hidden = !session.login;
    byId('home-resume').hidden = !lastWorkspace();
    byId('previews').hidden = !!session.login;
    byId('eyebrow').textContent = session.login ? '@' + session.login : 'Personal workspace';
    byId('home-intro').textContent = session.login ? 'Manage your repositories, indexes, and agent access.' : welcomeIntro;
}
const githubMessage = message => { byId('github-message').textContent = message; };
const github = (action, query, options) => requestJson(`/github/ui/${action}`, query, options);

function renderRepositories() {
    const term = byId('github-filter').value.trim().toLowerCase();
    const rows = repositories.filter(repo => repo.name.toLowerCase().includes(term)).map(repo => {
        const row = create('li');
        const button = create('button', 'repo-row');
        button.type = 'button';
        button.append(create('strong', '', repo.name), create('small', '', repo.connected ? 'Open graph' : 'Connect'));
        button.addEventListener('click', () => void openRepository(repo));
        row.append(button);
        return row;
    });
    if (!rows.length && term) { rows.push(create('li', 'file-message', 'No matches in the repositories loaded so far.')); }
    byId('github-repos').replaceChildren(...rows);
}

async function listRepositories(page = 1) {
    const selection = byId('github-installation').value;
    const request = ++repoList;
    const view = githubView;
    const more = byId('github-more-repos');
    if (page === 1) {
        repositories = [];
        byId('github-filter').value = '';
        byId('github-filter').hidden = true;
        more.hidden = true;
        renderRepositories();
    }
    more.disabled = true;
    githubMessage('Loading repositories…');
    try {
        const data = await github('repositories', { installationId: selection, page });
        if (request !== repoList || view !== githubView) { return; }
        repositories = [...repositories, ...data.repositories];
        nextRepo = data.next;
        more.hidden = !nextRepo;
        byId('github-filter').hidden = !repositories.length;
        renderRepositories();
        githubMessage(repositories.length || nextRepo ? '' : 'No readable repositories. Check the CodeMap app’s repository access on GitHub.');
    } catch (error) { if (request === repoList && view === githubView) { void githubError(error); } }
    finally { if (request === repoList) { more.disabled = false; } }
}

async function listInstallations(view, page = 1) {
    const select = byId('github-installation');
    const more = byId('github-more-installations');
    more.disabled = true;
    try {
        const data = await github('installations', { page });
        if (view !== githubView) { return; }
        const previous = select.options.length;
        for (const item of data.installations) { select.add(new Option(item.account, item.id)); }
        nextInstallation = data.next;
        more.hidden = !nextInstallation;
        byId('github-installations').hidden = !select.options.length && !nextInstallation;
        select.disabled = !select.options.length;
        if (!previous && select.value) { await listRepositories(); }
        else if (!select.options.length) { githubMessage('Install the CodeMap GitHub App and choose the repositories you want to connect.'); }
        else { githubMessage(''); }
    } catch (error) { if (view === githubView) { void githubError(error); } }
    finally { if (view === githubView) { more.disabled = false; } }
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
        const workspace = await github('connect', { installationId: byId('github-installation').value, repositoryId: repo.id }, { method: 'POST' });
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
        appSession = await requestJson('/auth/session');
        if (view !== githubView) { return; }
        const session = await github('session');
        if (view !== githubView) { return; }
        githubConnectedLogin = session.connectedLogin || session.login;
        githubNeedsReconnect = !!session.needsReconnect;
        if (!session.enabled) {
            byId('home-sign-in').hidden = true;
            byId('home-repositories').hidden = false;
            byId('home-repositories').textContent = 'Connect workspace';
            byId('home-intro').textContent = 'Connect a workspace to explore dependencies, trace imports, and inspect source code.';
            githubEnabled = false;
            if (initialize && appSession.enabled && !locationUrl.searchParams.has('workspace') && locationUrl.searchParams.get('view') !== 'sample') { showHome(); }
            profile();
            applyAccountSession();
            return;
        }
        if (githubLogin !== session.login) {
            dashboardRequest++;
            byId('dashboard-repos').replaceChildren();
            byId('repo-query').value = '';
            byId('repo-state').value = '';
            filterDashboard();
        }
        githubLogin = session.login;
        byId('github-connection').hidden = false;
        byId('manual-connection').hidden = !!session.browserOnly;
        updateHome(session);
        byId('repo-dashboard').hidden = !session.login;
        if (initialize && !locationUrl.searchParams.has('workspace')) {
            const id = locationUrl.searchParams.get('repo');
            if ((session.login || id || githubResult) && locationUrl.searchParams.get('view') !== 'sample') { showHome(); }
            if (githubResult && session.login && id && workspaceIdPattern.test(id)) { await reopenWorkspace(id, true); }
            else if (!session.login && id && workspaceIdPattern.test(id)) { byId('home-status').textContent = appSession.enabled && !appSession.user ? 'Sign in to CodeMap to open this repository.' : 'Connect GitHub to open this repository.'; }
        }
        if (session.login && (!initialize || githubResult) && !byId('web-home').hidden) { void refreshDashboard(); }
        byId('connect-label').textContent = session.login ? 'Repositories' : 'Connect repository';
        byId('connect').title = byId('connect-label').textContent;
        byId('connect-title').textContent = 'Connect a repository';
        if (!githubEnabled) { byId('manual-connection').open = false; }
        githubEnabled = true;
        profile();
        applyAccountSession();
        if (!session.login && project?.github) { showProject(undefined, demoMap('', '')); }
        if (!connection.open) { return; }
        byId('github-welcome').hidden = !!session.login;
        byId('github-picker').hidden = !session.login;
        githubMessage(message);
        if (!session.login) { return; }
        byId('github-account').textContent = `@${session.login}`;
        const installLink = byId('github-install-link');
        installLink.href = session.installUrl;
        installLink.hidden = false;
        byId('github-installations').hidden = true;
        byId('github-installation').replaceChildren();
        githubMessage('Loading GitHub accounts…');
        await listInstallations(view);
    } catch (error) {
        if (view === githubView) {
            githubMessage(error.message);
            byId('home-status').textContent = 'Unable to check sign in. Refresh or try again.';
        }
    }
}

byId('github-installation').addEventListener('change', () => { connectAttempt++; void listRepositories(); });
byId('github-more-installations').addEventListener('click', () => void listInstallations(githubView, nextInstallation));
byId('github-more-repos').addEventListener('click', () => void listRepositories(nextRepo));
byId('github-filter').addEventListener('input', renderRepositories);
async function disconnectGitHub(event) {
    const button = event.currentTarget;
    button.disabled = true;
    connectAttempt++;
    try {
        await github('sign-out', {}, { method: 'POST' });
        showProject(undefined, demoMap('', ''));
            showHome();
        byId('home-status').textContent = '';
        byId('github-picker').hidden = true;
        recordRoute(undefined, true);
        await loadGitHub(appSession.enabled ? 'GitHub disconnected.' : 'Signed out of CodeMap.');
    } catch (error) { githubMessage(error.message); }
    finally { button.disabled = false; }
}
byId('github-settings').addEventListener('click', () => {
    byId('connect-dialog').close();
    accountPage('settings'); recordRoute('settings');
});
byId('profile-github-disconnect').addEventListener('click', disconnectGitHub);
let dashboardRequest = 0;
let agentWorkspace;
let agentRequest = 0;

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
    byId('repo-matches').textContent = rows.length ? matches + ' of ' + rows.length : '';
}
byId('repo-query').addEventListener('input', filterDashboard);
byId('repo-state').addEventListener('change', filterDashboard);

let dashboardTimer, dashboardPending, dashboardAgain = false, retryDelay = 15000;
function scheduleDashboard() {
    clearTimeout(dashboardTimer);
    dashboardTimer = setTimeout(() => {
        if (githubLogin && !document.hidden && !byId('web-home').hidden) { void refreshDashboard(); }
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
    if (!byId('dashboard-repos').children.length) { message.textContent = 'Checking repository status…'; }
    try {
        const data = await github('dashboard');
        retryDelay = data.partial ? Math.min(120000, retryDelay * 2) : 15000;
        if (request !== dashboardRequest) { return; }
        message.textContent = data.partial ? 'Some installations could not be checked. Retry refresh.' : data.repositories.length ? '' : 'Connect a repository to start exploring its code.';
        byId('dashboard-repos').replaceChildren(...data.repositories.map(repo => {
            const row = create('li', 'repo-card');
            const state = { queued: 'Queued', ready: 'Up to date', syncing: 'Syncing', pending: 'Waiting to index', stale: 'Update failed · previous index available',
                error: 'Index failed', disconnected: 'Repository unavailable' }[repo.state] ?? repo.state;
            row.dataset.state = repo.state;
            const info = create('div', 'repo-info');
            info.append(create('h3', '', repo.repository), create('p', 'sync-state', state),
                create('p', '', repo.checkedAt ? `Checked ${new Date(repo.checkedAt).toLocaleString()}` : 'Waiting for first sync'));
            if (repo.failure) { info.append(create('p', '', repo.failure)); }
            if (repo.revision) { info.append(create('p', '', `Commit ${repo.revision.slice(0, 12)}`)); }
            const actions = create('div', 'diagram-actions');
            const open = create('button', 'primary', 'Open graph');
            open.type = 'button';
            open.addEventListener('click', () => void reopenWorkspace(repo.id));
            const reindex = create('button', 'quiet', 'Reindex');
            reindex.type = 'button';
            reindex.disabled = ['syncing', 'queued'].includes(repo.state);
            reindex.addEventListener('click', async () => {
                reindex.disabled = true;
                try { await github('reindex', { workspace: repo.id }, { method: 'POST' }); await refreshDashboard(); }
                catch (error) { message.textContent = error.message; reindex.disabled = false; }
            });
            const agents = create('button', 'quiet', 'Connect agent');
            agents.type = 'button';
            agents.addEventListener('click', () => void openAgentConnections(repo));
            actions.append(open, reindex, agents);
            if (repo.admin) {
                const remove = create('button', 'quiet', 'Disconnect');
                remove.onclick = async () => {
                    if (!confirm('Disconnect ' + repo.repository + ' for everyone? This deletes local snapshots, shared memory, agent access and receipts. GitHub files stay unchanged.')) { return; }
                    remove.disabled = true;
                    try {
                        await github('disconnect', { workspace: repo.id }, { method: 'POST' });
                        if (project?.id === repo.id) { showProject(undefined, demoMap('', '')); showHome(); }
                        if (lastWorkspace() === repo.id) {
                            try { localStorage.removeItem('codemap.last-workspace.' + githubLogin); } catch {}
                            byId('home-resume').hidden = true;
                        }
                        await refreshDashboard();
                    } catch (error) { message.textContent = error.message; remove.disabled = false; }
                };
                actions.append(remove);
            }
            row.append(info, actions);
            return row;
        }));
        filterDashboard();
        updateWelcome();
    } catch (error) { retryDelay = Math.min(120000, retryDelay * 2); if (request === dashboardRequest) { message.textContent = error.message; } }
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
                    await listAgentConnections();
                }
            } catch (error) { byId('web-agent-message').textContent = error.message; revoke.disabled = false; }
        });
        const renew = create('button', 'quiet', 'Make persistent');
        renew.type = 'button';
        renew.hidden = grant.persistent || !grant.canPersist;
        renew.addEventListener('click', async () => {
            renew.disabled = true;
            try {
                await github('agent-renew', { workspace: id, id: grant.id }, { method: 'POST' });
                if (id === agentWorkspace) {
                    byId('web-agent-message').textContent = 'Connection is now persistent. Your existing agent credential still works.';
                    await listAgentConnections();
                }
            } catch (error) { byId('web-agent-message').textContent = error.message; renew.disabled = false; }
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
    try { await listAgentConnections(); } catch (error) { byId('web-agent-message').textContent = error.message; }
}

byId('agent-check').addEventListener('click', async () => {
    const id = agentWorkspace;
    const message = byId('web-agent-message');
    message.textContent = 'Checking repository access…';
    try {
        const status = await load({ github: true, id }, 'status', {});
        if (id === agentWorkspace) {
            message.textContent = status.revision ? 'Access verified. Index available · ' + status.revision.slice(0, 12) +
                '. Last use below confirms agent authentication.' : 'Index unavailable · ' + (status.failure || status.state);
        }
    } catch (error) { if (id === agentWorkspace) { message.textContent = error.message; } }
});
byId('web-agent-create').addEventListener('click', async event => {
    const id = agentWorkspace;
    const button = event.currentTarget;
    button.disabled = true;
    try {
        const data = await github('agent-create', { workspace: id, name: byId('agent-name').value.trim() || 'My agent',
            scope: byId('agent-write').checked ? 'memory-write' : 'read' }, { method: 'POST' });
        if (id !== agentWorkspace || !byId('web-agent-dialog').open) { return; }
        byId('web-agent-token').value = data.credential;
        byId('web-agent-url').value = data.endpoint;
        byId('web-agent-result').hidden = false;
        byId('web-agent-prompt').value = agentSetupPrompt(data.endpoint, data.credential, byId('web-agent-repo').textContent, byId('agent-write').checked);
        byId('web-agent-message').textContent = data.persistent ?
            'Paste the setup prompt into a trusted agent. This connection survives logout and deployments. GitHub access renews automatically. Use Revoke to end access.' :
            'This deployment uses session connections. Sign in with a CodeMap account to create a persistent connection.';
        await listAgentConnections();
    } catch (error) { byId('web-agent-message').textContent = error.message; }
    finally { button.disabled = false; }
});
byId('web-agent-copy-prompt').addEventListener('click', async () => {
    const field = byId('web-agent-prompt');
    try { await navigator.clipboard.writeText(field.value); announce('Setup prompt copied. Paste it into a trusted agent.'); }
    catch { field.closest('details').open = true; field.focus(); field.select(); announce('Select and copy the highlighted setup prompt.'); }
});
byId('web-agent-copy').addEventListener('click', () => void copy(byId('web-agent-token').value, byId('web-agent-token')));
byId('web-agent-close').addEventListener('click', () => byId('web-agent-dialog').close());
byId('web-agent-dialog').addEventListener('close', () => { agentWorkspace = undefined; agentRequest++; byId('web-agent-token').value = ''; byId('web-agent-prompt').value = ''; });
byId('dashboard-refresh').addEventListener('click', () => void refreshDashboard());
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

byId('home-sample').addEventListener('click', () => { connectAttempt++; showProject(undefined, demoMap('', '')); recordRoute(); });
for (const button of document.querySelectorAll('[data-preview]')) {
    button.addEventListener('click', () => {
        byId('home-sample').click();
        showGraph(button.dataset.preview); recordRoute(undefined, true);
    });
}
byId('home-repositories').addEventListener('click', () => { connectAttempt++; byId('connect').click(); });
byId('home-resume').addEventListener('click', () => { const id = lastWorkspace(); if (id) { void reopenWorkspace(id); } });
byId('connect').addEventListener('click', () => {
    if (appSession.enabled && !appSession.user) { location.assign(accountSignInPath()); return; }
    if (appSession.enabled && !githubLogin && githubEnabled) { location.assign(githubSignInPath()); return; }
    byId('connect-error').textContent = '';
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
byId('use-demo').addEventListener('click', () => { connection.close(); showProject(undefined, demoMap('', '')); recordRoute(); });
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
// Snapshot the inspected page. Keep credentials, URL parameters and browser state out of the handoff.
const handoff = byId('handoff');
byId('handoff-open').onclick = () => {
    const view = currentView;
    if (!view) { return; }
    const lines = [
        project ? 'Repository: ' + (project.name || project.id) : 'Sample project: checkout-service',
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
            announce('Index updated. File tabs and filters were reset.');
        } else { announce('Index is up to date.'); }
    } catch (error) { announce(error.message); }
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
const inspectorTabs = [...document.querySelectorAll('.inspector [role=tab]')];
function inspect(tab) {
    for (const item of inspectorTabs) {
        item.setAttribute('aria-selected', String(item === tab));
        item.tabIndex = item === tab ? 0 : -1;
        byId(item.getAttribute('aria-controls')).hidden = item !== tab;
    }
}
for (const tab of inspectorTabs) {
    tab.addEventListener('click', () => inspect(tab));
    tab.addEventListener('keydown', event => {
        const index = inspectorTabs.indexOf(tab);
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: -1 }[event.key];
        if (next === undefined) { return; }
        event.preventDefault();
        const target = inspectorTabs.at(next % inspectorTabs.length);
        inspect(target);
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
    fetchFolder: (folder, offset) => project ? load(project, 'map', { folder, offset }) : demoMap('', '', folder),
    openFile(path) {
        showGraph('dependencies');
        void choose(path);
    },
    filterLanguage(language) {
        clearTimeout(filterTimeout);
        byId('filter').value = '';
        syncSearchControl();
        byId('language').value = language;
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
function fetchNetwork() {
    if (project) { return load(project, 'network', {}); }
    const paths = demo.map(file => file.path);
    return { paths, languages: demo.map(file => file.language), imports: demo.map(file => file.imports.map(target => paths.indexOf(target))) };
}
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
    byId('mobile-graph-view').value = type;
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
        activity['Graph switches']++;
        showGraph(button.dataset.graph);
        recordRoute();
    });
    byId('default-graph').add(new Option(button.textContent, button.dataset.graph));
}

const defaults = { 'default-graph': 'network', 'font-size': '13', numbers: true, grid: false };
function readPreference(key) {
    try { return localStorage.getItem('codemap.ui.' + key); } catch { return null; }
}
function savePreference(key, value) {
    try { localStorage.setItem('codemap.ui.' + key, value); return true; }
    catch { return false; }
}
function applySettings() {
    byId('source').style.fontSize = byId('font-size').value + 'px';
    byId('source').classList.toggle('no-numbers', !byId('numbers').checked);
    byId('diagram-frame').classList.toggle('no-grid', !byId('grid').checked);
}
function preferences(reset = false) {
    for (const [id, fallback] of Object.entries(defaults)) {
        const control = byId(id);
        const value = reset ? null : readPreference(id);
        if (control.type === 'checkbox') { control.checked = value === null ? fallback : value === 'true'; }
        else { control.value = [...control.options].some(o => o.value === value) ? value : fallback; }
        if (reset) { savePreference(id, fallback); }
    }
    applySettings();
}
preferences();
byId('settings-page').addEventListener('change', event => {
    const control = event.target;
    if (!['default-graph', 'font-size', 'numbers', 'grid'].includes(control.id)) { return; }
    savePreference(control.id, control.type === 'checkbox' ? control.checked : control.value);
    applySettings();
});
const resetWidths = require('../panelSizes.cjs')(byId('workspace'), document.querySelectorAll('.resize-handle'), readPreference, savePreference);
byId('restore-settings').addEventListener('click', () => { preferences(true); resetWidths(); });

const account = byId('account');
const recentFiles = new Map();
const sidebar = byId('sidebar');
const mobile = matchMedia('(max-width: 730px)');
function syncMobileNavigation() {
    const inWorkspace = !byId('workspace').hidden && byId('account').hidden;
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
    byId('reset-network').textContent = mobile.matches ? 'Reset' : '×';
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
const projectBar = document.querySelector('.project-bar');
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
    byId('page-context').textContent = button.id === 'dashboard' ? 'Projects' : button.title;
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
    const returning = workspace.hidden;
    showWorkbench();
    if (returning) { showGraph(graphType || 'network'); }
    recordRoute();
});
function showRecent() {
    const rows = [...recentFiles.values()].reverse().map(({file, line}) =>
        fileButton(file, 'file-row', () => {
            closePage();
            setExpanded(false);
            setPane('inspector');
            inspect(byId('code-tab'));
            if (graphType !== 'network') { showGraph('dependencies'); }
            void choose(file.path, line);
        }));
    byId('recent-list').replaceChildren(...rows);
    byId('recent-message').textContent = rows.length ? 'Recently viewed in ' + byId('project-name').textContent :
        byId('workspace').hidden ? 'Open a project to view its recent files.' : 'No recent files in this project.';
    byId('recent-clear').hidden = !rows.length;
}
byId('recent-clear').addEventListener('click', () => { recentFiles.clear(); showRecent(); });
byId('connection-manage').addEventListener('click', () => byId('connect').click());
async function connectionsPage() {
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
            byId('connection-verified').textContent = data.agentVerifiedAt ? 'Context request verified ' + new Date(data.agentVerifiedAt).toLocaleString() :
                'Waiting for the first codemap_context request. After connecting your agent, return here to verify.';
        } catch (error) { if (request === connectionPageRequest) { message.textContent = error.message; } }
        return;
    }
    message.textContent = githubLogin ? 'Loading repositories…' : 'The sample project has no MCP endpoint. Connect a repository to configure an agent.';
    if (!githubLogin) { return; }
    try {
        const { repositories } = await github('dashboard');
        if (request !== connectionPageRequest) { return; }
        message.textContent = repositories.length ? '' : 'No connected repositories yet.';
        for (const repo of repositories) {
            const row = create('div', 'setting');
            const manage = create('button', 'quiet', 'Manage');
            manage.addEventListener('click', () => void openAgentConnections(repo));
            row.append(create('strong', '', repo.repository), manage);
            list.append(row);
        }
    } catch (error) { if (request === connectionPageRequest) { message.textContent = error.message; } }
}

function profile() {
    const name = readPreference('name.' + profileKey()) || '';
    byId('display-name').value = name;
    byId('profile-login').textContent = name || appSession.user?.name || githubLogin || 'Guest';
    byId('profile-description').textContent = appSession.enabled ? appSession.user ?
        'Signed in to CodeMap' + (githubLogin ? ' · GitHub connected as @' + githubLogin : githubConnectedLogin ?
            ' · Reconnect GitHub @' + githubConnectedLogin : ' · GitHub not connected') : 'Sign in to CodeMap to connect your repositories.' : githubLogin ? 'Signed in with GitHub as @' + githubLogin :
        githubEnabled ? 'Sign in to connect your GitHub repositories.' : 'Local workspace access';
    byId('profile-signin').href = byId('home-sign-in').href;
    byId('profile-signin').hidden = !!githubLogin || !githubEnabled;
    if (appSession.enabled) {
        byId('profile-signin').href = accountSignInPath(); byId('profile-signin').textContent = 'Sign in';
        byId('profile-signin').hidden = !!appSession.user;
    }
    byId('profile-manage').hidden = !githubLogin && githubEnabled;
    if (appSession.enabled) {
        byId('profile-manage').hidden = !appSession.user || !githubEnabled;
        byId('profile-manage').textContent = githubConnectedLogin ? 'Manage GitHub' : 'Connect GitHub';
    }
    byId('profile-github-disconnect').hidden = !githubConnectedLogin && !githubLogin;
    byId('settings-github-status').textContent = githubConnectedLogin || githubLogin ?
        (githubNeedsReconnect ? 'Reconnect GitHub @' : 'Connected as @') + (githubConnectedLogin || githubLogin) :
        'Connect GitHub to choose your repositories.';
    byId('profile-signout').hidden = !appSession.enabled || !appSession.user;
    const label = name || appSession.user?.name || githubLogin;
    byId('avatar').textContent = label ? [...label].slice(0, 2).join('').toUpperCase() : 'G';
}
function usage() {
    byId('metrics').replaceChildren(...stats(activity));
    const summary = byId('usage-project');
    summary.replaceChildren();
    if (byId('workspace').hidden) { summary.textContent = 'Open a repository to see its index size.'; return; }
    summary.append(...stats({ Project: byId('project-name').textContent, 'Indexed files': currentMap.total,
        'Static imports': currentMap.edges, Languages: Object.keys(currentMap.counts).length }));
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
    if (page === 'settings') { profile(); }
    if (page === 'usage') { usage(); }
    if (page === 'recent') { showRecent(); }
    if (page === 'connections') { void connectionsPage(); }
    if (page === 'pilot') { void pilotUI.show(); }
    account.hidden = false;
    syncMobileNavigation();
    byId('account-close').textContent = byId('workspace').hidden ? '← Dashboard' : '← Back to workspace';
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
    byId('profile-message').textContent = saved ? 'Saved in this browser.' : 'Browser storage unavailable.';
    if (saved) { profile(); }
});
byId('reset-usage').addEventListener('click', () => {
    for (const key of Object.keys(activity)) { activity[key] = 0; }
    usage();
});

const pilotUI = require('./pilot-ui.cjs')({ byId, create, getProject: () => project, requestJson,
    connect: () => byId('connect').click(), agents: () => accountPage('connections'),
    explore: async () => {
        const active = project;
        const data = await load(active, 'network', {});
        if (project !== active) { return; }
        const script = /\.[cm]?[jt]sx?$/i;
        const target = selected && script.test(selected) ? selected : data.paths.find(path => script.test(path));
        closePage();
        if (!target) { setPane('files'); announce('Change impact supports JavaScript and TypeScript. Browse files to inspect other languages.'); return; }
        await choose(target); setPane('inspector'); byId('details-tab').click(); byId('impact').click(); recordRoute();
    } });
new ResizeObserver(drawEdges).observe(byId('graph-inner'));
showProject(undefined, demoMap('', ''));
if (['signed-in', 'signin-error', 'installed'].includes(githubResult)) {
    locationUrl.searchParams.delete('github');
    window.history.replaceState(null, '', locationUrl);
    if (!workspaceIdPattern.test(locationUrl.searchParams.get('repo') ?? '')) { connection.showModal(); }
}
if (!hint && locationUrl.searchParams.has('repo')) { showHome(); }
void loadGitHub(githubResult === 'signin-error' ? 'GitHub sign-in did not finish. Try again.' : '', true).then(() => { if (!githubResult) { void restoreRoute(); } });
