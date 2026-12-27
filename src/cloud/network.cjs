'use strict';

const { forceSimulation, forceLink, forceManyBody, forceCollide, forceX, forceY } = require('d3-force');
const palette = ['#369dff', '#ac86ff', '#42ddbb', '#ffae56', '#fa789f', '#42d8ff', '#c1d976', '#929bae'];

function topology({ paths, imports }) {
    const groups = new Map();
    const nodes = paths.map((path, id) => {
        const folder = path.includes('/') ? path.split('/')[0] : 'Root';
        if (!groups.has(folder)) { groups.set(folder, palette[groups.size % palette.length]); }
        return { id, path, name: path.split('/').pop(), color: groups.get(folder), neighbors: new Set(), incoming: 0, outgoing: 0, edges: [], related: [] };
    });
    const links = [];
    imports.forEach((targets, from) => {
        for (const to of targets) {
            const source = nodes[from], target = nodes[to];
            source.outgoing++; target.incoming++;
            if (source !== target) {
                source.neighbors.add(target);
                target.neighbors.add(source);
            }
            const edge = { source, target };
            links.push(edge); source.edges.push(edge);
            if (target !== source) { target.edges.push(edge); }
        }
    });
    for (const node of nodes) { node.radius = Math.min(18, 5 + Math.sqrt(node.neighbors.size) * 2.7); }
    const layoutLinks = relationshipLinks(nodes, links);
    return { nodes, links, layoutLinks, groups };
}

// Shared neighbors describe structural affinity, not an additional import.
// Ignore broad hubs when discovering pairs: importing one ubiquitous utility
// should not create a clique, or quadratic work, across the repository.
function relationshipLinks(nodes, links) {
    const outgoing = new Map(nodes.map(node => [node, new Set()]));
    for (const { source, target } of links) { outgoing.get(source).add(target); }
    const overlap = (a, b) => {
        let shared = 0;
        const smaller = a.neighbors.size < b.neighbors.size ? a : b;
        const larger = smaller === a ? b : a;
        for (const neighbor of smaller.neighbors) {
            if (larger.neighbors.has(neighbor)) { shared++; }
        }
        const direct = a.neighbors.has(b) ? 2 : 0;
        return shared / Math.max(1, a.neighbors.size + b.neighbors.size - direct - shared);
    };
    const layoutLinks = [];
    const pairs = new Set();
    const add = (source, target, affinity) => {
        const key = Math.min(source.id, target.id) + ':' + Math.max(source.id, target.id);
        if (source === target || pairs.has(key)) { return; }
        pairs.add(key);
        layoutLinks.push({ source, target, affinity });
        source.related.push({ node: target, affinity });
        target.related.push({ node: source, affinity });
    };
    for (const edge of links) {
        edge.affinity = .55 + .3 * overlap(edge.source, edge.target) +
            (outgoing.get(edge.target).has(edge.source) ? .15 : 0);
        add(edge.source, edge.target, edge.affinity);
    }
    for (const node of nodes) {
        // Bound candidate discovery even for a node importing many small modules.
        const candidates = new Set();
        for (const neighbor of [...node.neighbors].slice(0, 32)) {
            if (neighbor.neighbors.size > 32) { continue; }
            for (const other of neighbor.neighbors) {
                if (other !== node && !node.neighbors.has(other)) { candidates.add(other); }
            }
        }
        const closest = [...candidates].map(other => ({ node: other, affinity: .45 * overlap(node, other) }))
            .filter(other => other.affinity >= .15)
            .sort((a, b) => b.affinity - a.affinity || a.node.id - b.node.id).slice(0, 4);
        for (const other of closest) { add(node, other.node, other.affinity); }
    }
    for (const node of nodes) { node.related.sort((a, b) => b.affinity - a.affinity || a.node.id - b.node.id); }
    return layoutLinks;
}

function relationshipSimulation(nodes, layoutLinks) {
    return forceSimulation(nodes)
        .force('links', forceLink(layoutLinks).distance(edge => 190 - 120 * edge.affinity)
            .strength(edge => .12 + .65 * edge.affinity))
        .force('charge', forceManyBody().strength(-650).distanceMax(600))
        .force('avoid', forceCollide(43))
        .force('x', forceX().strength(.035)).force('y', forceY().strength(.035))
        .alphaDecay(.075).stop();
}

function filterGraph(data, folder, language) {
    const ids = new Map();
    const paths = [];
    for (const [id, path] of data.paths.entries()) {
        if (folder && (path.includes('/') ? path.split('/')[0] + '/' : '.') !== folder) { continue; }
        if (language && data.languages[id] !== language) { continue; }
        ids.set(id, paths.length);
        paths.push(path);
    }
    const imports = Array.from(ids.keys(), id => data.imports[id].filter(to => ids.has(to)).map(to => ids.get(to)));
    return { paths, imports };
}

function network({ search, folder, language, find, announce, canvas, legend, status, open, updateZoom }) {
    const ctx = canvas.getContext('2d');
    let nodes = [], links = [], ranked = [], selected, hovered, drag, simulation, frame;
    let width = 0, height = 0, fitScale = 1, scale = 1, dx = 0, dy = 0, fitted = true;
    let generation = 0, loaded = false;
    const hitLabels = [];
    const clearFilters = search.querySelector('[type=reset]');
    function updateFilters() {
        clearFilters.hidden = !(folder.value || language.value || find.value);
    }
    find.addEventListener('input', () => { lastQuery = undefined; updateFilters(); });
    search.addEventListener('reset', event => {
        event.preventDefault();
        folder.value = language.value = find.value = '';
        folder.dispatchEvent(new Event('change'));
        find.focus();
    });
    const radius = n => Math.min(30, Math.max(2, n.radius * Math.sqrt(scale)));
    let original, getCurrent, lastQuery;
    function reset(clear = true) {
        if (clear) {
            original = undefined;
            find.value = '';
            folder.replaceChildren(new Option('Folders', ''));
            language.replaceChildren(new Option('Languages', ''));
        }
        updateFilters();
        lastQuery = undefined;
        generation++;
        simulation?.stop();
        simulation = undefined;
        cancelAnimationFrame(frame);
        frame = undefined;
        loaded = false;
        fitted = true;
        selected = hovered = drag = undefined;
        nodes = []; links = []; ranked = [];
        hitLabels.length = 0;
        legend.replaceChildren();
        canvas.title = '';
        canvas.style.cursor = 'grab';
        status.textContent = '';
        ctx.clearRect(0, 0, width, height);
    }

    function fit() {
        if (!width || !height || !nodes.length) { return; }
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const n of nodes) {
            x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x);
            y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y);
        }
        // Rotate the initial layout to use a tall phone canvas without distorting links.
        if (height > width * 1.35 && x1-x0 > y1-y0 && simulation?.alpha() < .001 && !nodes.some(n => n.fx !== undefined && n.fx !== null)) {
            for (const node of nodes) { [node.x, node.y] = [node.y, node.x]; }
            [x0,x1,y0,y1] = [y0,y1,x0,x1];
        }
        fitScale = scale = Math.min(1.6, Math.max(40, width - Math.min(124, width * 0.22)) / Math.max(1, x1 - x0),
            Math.max(40, height - 164) / Math.max(1, y1 - y0));
        dx = (width - (x1 + x0) * scale) / 2;
        dy = (height - (y1 + y0) * scale) / 2 + 8;
        fitted = true;
        paint();
    }
    function resize() {
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (!w || !h) { return; }
        const ratio = Math.min(devicePixelRatio || 1, 2);
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(h * ratio);
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        dx += (w - width) / 2; dy += (h - height) / 2;
        width = w; height = h;
        if (fitted) { fit(); }
        paint();
    }
    new ResizeObserver(resize).observe(canvas);

    function zoom(factor, x = width / 2, y = height / 2) {
        if (!nodes.length) { return; }
        const next = Math.max(fitScale / 5, Math.min(Math.max(10, fitScale * 8), scale * factor));
        dx = x - (x - dx) * next / scale;
        dy = y - (y - dy) * next / scale;
        scale = next;
        fitted = false;
        paint();
    }
    function paint() {
        if (frame || !nodes.length) { return; }
        frame = requestAnimationFrame(() => {
            frame = undefined;
            if (!canvas.clientWidth) { return; }
            updateZoom(Math.round(100 * scale / fitScale), scale <= fitScale / 5, scale >= Math.max(10, fitScale * 8));
            ctx.clearRect(0, 0, width, height);
            const focus = hovered || selected;
            for (const node of nodes) {
                node.px = node.x * scale + dx;
                node.py = node.y * scale + dy;
            }
            // Batch ordinary edges. Draw highlighted, directed links over them.
            // Three batches retain cheap canvas drawing while showing affinity.
            for (let band = 0; band < 3; band++) {
                ctx.beginPath();
                for (const {source, target, affinity} of links) {
                    if (Math.min(2, Math.floor((affinity - .55) * 7)) !== band) { continue; }
                    ctx.moveTo(source.px, source.py);
                    ctx.lineTo(target.px, target.py);
                }
                ctx.strokeStyle = links.length > 500 ? ['#42628a55', '#5e8abb77', '#88b9dfaa'][band] : ['#486b97', '#6996bf', '#88b9df'][band];
                ctx.lineWidth = .8 + band * .8;
                ctx.stroke();
            }
            for (const {source, target, affinity} of (links.length > 100 ? focus?.edges ?? [] : links)) {
                ctx.lineWidth = 1 + (affinity - .55) * 5;
                const angle = Math.atan2(target.py - source.py, target.px - source.px);
                const c = Math.cos(angle), s = Math.sin(angle);
                const x = target.px - (radius(target) + 3) * c, y = target.py - (radius(target) + 3) * s;
                const active = source === focus || target === focus;
                ctx.fillStyle = ctx.strokeStyle = active ? (source === focus ? '#55dcca' : '#69aaff') : '#527cab';
                if (active) {
                    ctx.beginPath(); ctx.moveTo(source.px, source.py); ctx.lineTo(x, y); ctx.stroke();
                }
                if (active || links.length < 100) {
                    ctx.beginPath(); ctx.moveTo(x, y);
                    ctx.lineTo(x - 6*c - 3*s, y - 6*s + 3*c);
                    ctx.lineTo(x - 6*c + 3*s, y - 6*s - 3*c);
                    ctx.fill();
                }
            }
            const labels = [];
            for (const n of ranked) {
                const x = n.px, y = n.py, r = radius(n);
                if (x < -r || y < -r || x > width + r || y > height + r) { continue; }
                const active = n === selected || n === hovered;
                if (active) {
                    ctx.fillStyle = n.color + '28';
                    ctx.beginPath(); ctx.arc(x,y,r+9,0,Math.PI*2); ctx.fill();
                }
                ctx.fillStyle = n.color;
                if (active || nodes.length < 100) {
                    ctx.shadowColor = n.color;
                    ctx.shadowBlur = active ? 18 : 4;
                }
                ctx.beginPath(); ctx.arc(x,y,r,0,Math.PI*2); ctx.fill(); ctx.shadowBlur = 0;
                if (active) {
                    ctx.beginPath(); ctx.arc(x,y,r+3,0,Math.PI*2);
                    ctx.strokeStyle = '#e4f3ff'; ctx.stroke();
                }
                if (active) { labels.unshift(n); }
                else if (labels.length < 180) { labels.push(n); }
            }
            hitLabels.length = 0;
            ctx.font = '12px -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.textBaseline = 'middle';
            for (const n of labels) {
                const active = n === selected || n === hovered;
                const text = n === hovered ? n.path : n.name;
                const w = Math.min(width - 16, ctx.measureText(text).width + 10);
                const x = Math.max(6, Math.min(width - w - 6, n.px - w / 2));
                const below = n.py + radius(n) + 6;
                const above = n.py - radius(n) - 24;
                const y = [below, above].find(top => top >= 30 && top < height - 20 &&
                    !hitLabels.some(b => x < b.x + b.w && x+w > b.x && Math.abs(top-b.y) < 20) &&
                    !labels.some(o => o !== n && Math.abs(o.py - top - 9) < radius(o) + 9 &&
                        o.px > x - radius(o) && o.px < x+w+radius(o))) ?? (active ? below : undefined);
                if (y === undefined) { continue; }
                ctx.fillStyle = active ? '#09274d' : '#090b0fdd';
                ctx.fillRect(x,y,w,18);
                ctx.fillStyle = active ? '#fff' : '#d1d9e4';
                ctx.fillText(text,x+5,y+9,w-10);
                hitLabels.push({x,y,w,node:n});
            }
        });
    }
    function describe(node) {
        return node.path + ' · Imports ' + node.outgoing +
            ' · Imported by ' + node.incoming + ' in the visible graph.' +
            (node.related.length ? ' Closest connections: ' + node.related.slice(0, 3).map(other => other.node.path).join(', ') + '.' : '');
    }
    function select(path, reveal = false) {
        selected = nodes.find(n => n.path === path);
        if (selected) { canvas.setAttribute('aria-label', describe(selected)); }
        if (selected && reveal && (selected.px < 10 || selected.py < 20 || selected.px > width-10 || selected.py > height-50)) {
            fitted = false;
            dx = width/2 - selected.x*scale; dy = height/2 - selected.y*scale;
        }
        paint();
    }
    search.addEventListener('submit', event => {
        event.preventDefault();
        const query = find.value.trim().toLowerCase();
        if (!query) { fit(); return; }
        const matches = nodes.filter(node => node.path.toLowerCase().includes(query));
        if (!matches.length) { announce('No matching file in the visible graph.'); return; }
        const exact = matches.find(node => node.path.toLowerCase() === query) ??
            matches.find(node => node.name.toLowerCase() === query);
        const next = query === lastQuery ? matches[(matches.indexOf(selected) + 1) % matches.length] : exact ?? matches[0];
        lastQuery = query;
        fitted = false;
        scale = Math.max(1, fitScale);
        dx = width / 2 - next.x * scale;
        dy = height / 2 - next.y * scale;
        select(next.path);
        open(next.path);
        announce(next.path + (matches.length > 1 ? ' · Enter cycles ' + matches.length + ' results' : ''));
    });
    for (const control of [folder, language]) {
        control.addEventListener('change', () => {
            if (!original) { return; }
            reset(false);
            void show(() => original, getCurrent);
        });
    }
    async function show(fetchGraph, current) {
        resize();
        if (loaded) { select(current()); return; }
        const id = ++generation;
        status.textContent = 'Loading repository…';
        try {
            const data = await fetchGraph();
            if (id !== generation) { return; }
            if (!original) {
                original = data;
                getCurrent = current;
                const folders = new Set(data.paths.map(path => path.includes('/') ? path.split('/')[0] + '/' : '.'));
                for (const value of [...folders].sort()) { folder.add(new Option(value, value)); }
                for (const value of [...new Set(data.languages)].sort()) { language.add(new Option(value, value)); }
            }
            const graph = topology(filterGraph(data, folder.value, language.value));
            nodes = graph.nodes;
            links = graph.links;
            ranked = [...nodes].sort((a,b) => b.radius - a.radius);
            loaded = true;
            status.textContent = nodes.length ? '' : data.paths.length ? 'No files match these filters. Clear filters to see all files.' : 'No indexed files.';
            for (const [group, color] of graph.groups) {
                const item = document.createElement('span');
                item.textContent = group;
                item.style.setProperty('--group', color);
                legend.append(item);
            }
            if (!nodes.length) { return; }
            fitted = true;
            simulation = relationshipSimulation(nodes, graph.layoutLinks);
            // Bound solver work for large overviews while retaining relationship
            // distances. Never leave a continuously running simulation behind.
            if (nodes.length > 1000 || links.length > 5000) {
                simulation.tick(24);
                select(current());
                fit();
                return;
            }
            if (nodes.length <= 80) { simulation.tick(95); }
            else {
                simulation.on('tick', () => fitted ? fit() : paint()).restart();
            }
            select(current());
            fit();
        } catch (error) { if (id === generation) { status.textContent = error.message; } }
    }
    function hit(x,y) {
        let best, distance = Infinity;
        for (const n of nodes) {
            const d = (n.px-x)**2 + (n.py-y)**2;
            if (d < distance && d <= (radius(n)+6)**2) { best = n; distance = d; }
        }
        return best || hitLabels.find(b => x >= b.x && x <= b.x+b.w && y >= b.y && y <= b.y+18)?.node;
    }
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        zoom(Math.exp(-Math.max(-200, Math.min(200, e.deltaY * (e.deltaMode ? 16 : 1))) * .003), e.offsetX, e.offsetY);
    }, { passive: false });
    canvas.addEventListener('pointerdown', e => {
        if (e.button || drag) { return; }
        canvas.setPointerCapture(e.pointerId);
        const node = hit(e.offsetX,e.offsetY);
        drag = { id: e.pointerId, x:e.offsetX, y:e.offsetY, dx, dy, node, nx:node?.x, ny:node?.y };
    });
    canvas.addEventListener('pointermove', e => {
        if (!drag) {
            const next = hit(e.offsetX,e.offsetY);
            if (next !== hovered) {
                hovered = next;
                canvas.style.cursor = hovered ? 'pointer' : 'grab';
                canvas.title = hovered?.path || '';
                paint();
            }
            return;
        }
        if (drag.id !== e.pointerId) { return; }
        const mx = e.offsetX - drag.x, my = e.offsetY - drag.y;
        if (!drag.moved && Math.hypot(mx,my) < 4) { return; }
        fitted = false;
        drag.moved = true;
        const n = drag.node;
        if (n) {
            n.x = n.fx = drag.nx + mx / scale;
            n.y = n.fy = drag.ny + my / scale;
        } else { dx = drag.dx + mx; dy = drag.dy + my; }
        paint();
    });
    canvas.addEventListener('pointerup', e => {
        if (drag?.id !== e.pointerId) { return; }
        const target = !drag.moved && drag.node;
        drag = undefined;
        if (target) { open(target.path); }
    });
    canvas.addEventListener('lostpointercapture', e => { if (drag?.id === e.pointerId) { drag = undefined; } });
    canvas.addEventListener('pointerleave', () => { hovered = undefined; paint(); });
    canvas.addEventListener('keydown', e => {
        if (!nodes.length) { return; }
        if (e.key === 'Enter' && selected) { open(selected.path); }
        else if (e.key === '+' || e.key === '=') { zoom(1.25); }
        else if (e.key === '-') { zoom(.8); }
        else if (e.key === '0') { fit(); }
        else if (['ArrowRight','ArrowLeft'].includes(e.key)) {
            const next = nodes[(nodes.indexOf(selected) + (e.key === 'ArrowRight' ? 1 : -1) + nodes.length) % nodes.length];
            open(next.path);
        } else { return; }
        e.preventDefault();
    });
    return { show, reset, select, zoom, fit };
}
module.exports = { network, topology, filterGraph, relationshipSimulation };
