'use strict';

const { forceSimulation, forceLink, forceManyBody, forceCollide, forceX, forceY } = require('d3-force');
const palette = ['#63dba6', '#b4b4b4', '#80aa98', '#43ad81', '#dedede', '#8a8a8a', '#a3d7be', '#778d83'];

function topology({ paths, imports }) {
    const groups = new Map();
    const nodes = paths.map((path, id) => {
        const slash = path.indexOf('/');
        const folder = slash < 0 ? 'Root' : path.slice(0, slash);
        if (!groups.has(folder)) { groups.set(folder, palette[groups.size % palette.length]); }
        return { id, path, name: path.slice(path.lastIndexOf('/')+1), color: groups.get(folder), neighbors: new Set(), incoming: 0, outgoing: 0, edges: [], related: [] };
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

function relationshipSimulation(nodes, layoutLinks, aspect = 1) {
    // Give the center of medium-sized maps room for labels and touch targets.
    const spread = nodes.length > 24 && nodes.length <= 400;
    const stretch = spread ? Math.max(.48, Math.min(2, aspect)) : 1;
    return forceSimulation(nodes)
        .force('links', forceLink(layoutLinks).distance(edge => 190 - 120 * edge.affinity)
            .strength(edge => .12 + .65 * edge.affinity))
        .force('charge', forceManyBody().strength(-650).distanceMax(600))
        .force('avoid', spread ? forceCollide(72).iterations(3) : forceCollide(43))
        .force('x', forceX().strength((spread ? .09 : .035) / stretch))
        .force('y', forceY().strength((spread ? .09 : .035) * stretch))
        .alphaDecay(.075).stop();
}

function filterGraph(data, folder, language) {
    if (!folder && !language) { return data; }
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

// A single import hub with isolated files or pairs fits three stable lanes.
// Keep the coordinates independent of selection so following an edge preserves orientation.
function laneLayout(nodes, hub, width, height) {
    if (!hub || hub.neighbors.size < 3 || nodes.length > 16) { return false; }
    const left = [], right = [], rows = [];
    for (const n of nodes) {
        if (n === hub) { continue; }
        if (n.edges.length > 1) { return false; }
        if (hub.neighbors.has(n)) { (n.outgoing ? left : right).push(n); }
        else if (!n.edges.length) { rows.push([n]); }
        else if (n.outgoing) { rows.push([n, n.edges[0].target]); }
    }
    const count = Math.max(left.length, right.length);
    if (count > 5 || rows.length > 3 || !left.length || !right.length) { return false; }
    if (rows.flat().length > 5) { return false; }
    const spacing = width >= 480 ? Math.max(72, Math.min(125, (height - 108) / count)) : 112;
    hub.x = hub.y = 0;
    for (const lane of [left, right]) {
        lane.forEach((n,i) => {
            const offset = Math.abs(i - (lane.length-1)/2);
            n.x = (lane === left ? -1 : 1) * (230 - Math.min(1, Math.max(0,offset - .5))*30);
            n.y = (i - (lane.length-1)/2) * spacing;
        });
    }
    // Place independent components along the bottom margin.
    const others = rows.flat();
    others.forEach((n,i) => {
        n.x = (i - (others.length-1)/2) * 460 / Math.max(1, others.length-1);
        n.y = (count+1)*spacing/2 + 15;
    });
    return true;
}

function network({ search, folder, language, find, announce, canvas, status, open, updateZoom, inspectSelection }) {
    const byId = id => canvas.ownerDocument.getElementById(id);
    const matchPanel = byId('graph-matches');
    const matchCount = byId('graph-match-count');
    const summary = byId('graph-summary');
    const retry = byId('network-retry');
    const picker = byId('graph-files-dialog');
    const options = byId('graph-file-options');
    const ctx = canvas.getContext('2d');
    const theme = getComputedStyle(canvas);
    const incomingColor = theme.getPropertyValue('--incoming').trim();
    const outgoingColor = theme.getPropertyValue('--outgoing').trim();
    let nodes = [], links = [], ranked = [], selected, hovered, drag, simulation, frame;
    let lanes = false;
    let width = 0, height = 0, fitScale = 1, scale = 1, dx = 0, dy = 0, fitted = true;
    let generation = 0, loaded = false;
    const hitLabels = [];
    const hitGrid = new Map();
    const labelWidths = new Map();
    let previousZoom;
    const pointers = new Map();
    let pinch;
    const clearFilters = search.querySelector('[type=reset]');
    function updateFilters() {
        clearFilters.hidden = !(folder.value || language.value || find.value);
        const toggle = search.querySelector('#graph-filters-toggle');
        const count = Number(!!folder.value) + Number(!!language.value);
        if (toggle) { toggle.textContent = count ? 'Filters · ' + count : 'Filters'; }
        const badge = byId('mobile-filter-count');
        if (badge) { badge.hidden = !count; badge.textContent = count || ''; }
    }
    find.addEventListener('input', () => { lastQuery = undefined; matchPanel.hidden = true; updateFilters(); });
    search.addEventListener('reset', event => {
        event.preventDefault();
        folder.value = language.value = find.value = '';
        language.dispatchEvent(new Event('input'));
        folder.dispatchEvent(new Event('change'));
        find.focus();
    });
    const radius = n => Math.min(30, Math.max(2, n.radius * Math.sqrt(scale)));
    let original, getCurrent, lastQuery, travel;
    const recenter = byId('recenter');
    const focusButton = byId('focus-connections');
    let direct = false;
    function updateSummary() {
        if (!original) { return; }
        const fileCount = direct ? selected.neighbors.size + 1 : nodes.length;
        const edgeCount = direct ? selected.edges.length : links.length;
        summary.textContent = (direct ? 'Focus · ' : '') + fileCount + ' of ' + original.paths.length +
            ' files · ' + edgeCount + ' visible imports' +
            (folder.value || language.value ? ' · Connections outside these filters are hidden.' : '');
    }
    function setDirect(value) {
        direct = value;
        hovered = undefined;
        focusButton.setAttribute('aria-pressed', String(value));
        focusButton.title = value ? 'Show the full network' : 'Show only direct connections';
        if (!focusButton.hidden) { byId('zoom-reset').title = value ? 'Fit direct connections' : 'Fit all files'; }
    }
    focusButton.onclick = () => {
        if (!selected) { return; }
        setDirect(!direct);
        updateSummary();
        fit();
        announce(direct ? selected.path + ' · ' + selected.neighbors.size + ' directly connected files' : 'Full network restored');
    };
    function visible(node) {
        return !direct || node === selected || selected.neighbors.has(node);
    }
    function stopTravel() {
        cancelAnimationFrame(travel?.frame);
        travel = undefined;
    }
    function center(node, targetScale = scale) {
        stopTravel();
        if (!node) { return; }
        fitted = false;
        const start = performance.now(), x = dx, y = dy, initial = scale;
        const instant = matchMedia('(prefers-reduced-motion: reduce)').matches;
        function move(now) {
            const t = instant ? 1 : 1 - Math.pow(1 - Math.min(1, (now-start)/190), 3);
            scale = initial + (targetScale-initial)*t;
            dx = x + (width/2 - node.x*targetScale - x)*t;
            dy = y + (height/2 - node.y*targetScale - y)*t;
            paint();
            travel = t < 1 ? { frame: requestAnimationFrame(move), scale: targetScale } : undefined;
        }
        move(start);
    }
    recenter.onclick = () => center(selected);
    function reset(clear = true) {
        stopTravel();
        recenter.disabled = true;
        focusButton.disabled = true;
        setDirect(false);
        if (clear) {
            original = undefined;
            find.value = '';
            folder.replaceChildren(new Option('Folders', ''));
            language.replaceChildren(new Option('Languages', ''));
        }
        updateFilters();
        summary.textContent = '';
        canvas.setAttribute('aria-label', 'Repository network');
        lastQuery = undefined;
        matchPanel.hidden = true;
        retry.hidden = true;
        pointers.clear(); pinch = undefined;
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
        hitGrid.clear();
        labelWidths.clear();
        previousZoom = undefined;
        canvas.title = '';
        canvas.style.cursor = 'grab';
        status.textContent = '';
        ctx.clearRect(0, 0, width, height);
    }

    function fit() {
        stopTravel();
        if (!width || !height || !nodes.length) { return; }
        if (lanes && !nodes.some(n => n.fx !== null && n.fx !== undefined)) { laneLayout(nodes, ranked[0], width, height); }
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const n of nodes) {
            if (!visible(n)) { continue; }
            x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x);
            y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y);
        }
        // Rotate the initial layout to use a tall phone canvas without distorting links.
        if (!direct && !lanes && height > width * 1.35 && x1-x0 > y1-y0 && (simulation?.alpha() ?? 0) < .001 && !nodes.some(n => n.fx !== undefined && n.fx !== null)) {
            for (const node of nodes) { [node.x, node.y] = [node.y, node.x]; }
            [x0,x1,y0,y1] = [y0,y1,x0,x1];
        }
        fitScale = scale = Math.min(1.6, Math.max(40, width - Math.min(lanes ? 216 : 124, width * 0.31)) / Math.max(1, x1 - x0),
            Math.max(40, height - (lanes ? 92 : 90)) / Math.max(1, y1 - y0));
        dx = (width - (x1 + x0) * scale) / 2;
        dy = (height - (y1 + y0) * scale) / 2;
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
        else if (travel && selected) { center(selected, travel.scale); }
        paint();
    }
    new ResizeObserver(resize).observe(canvas);

    function zoom(factor, x = width / 2, y = height / 2) {
        stopTravel();
        if (!nodes.length) { return; }
        const next = Math.max(fitScale / 5, Math.min(Math.max(10, fitScale * 8), scale * factor));
        dx = x - (x - dx) * next / scale;
        dy = y - (y - dy) * next / scale;
        scale = next;
        fitted = false;
        paint();
    }
    const fileIcon = new Path2D('M4 2H13L19 8V22H4Z M13 2V8H19 M8 13h7M8 17h5');
    const codeIcon = new Path2D('M8 6L2 12L8 18M16 6L22 12L16 18M14 3L10 21');
    function drawLanes(focus, selectedColor, accent) {
        hitLabels.length = 0;
        const unit = Math.min(scale, 1.18);
        const hub = ranked[0];
        for (const n of nodes) {
            if (!visible(n)) { continue; }
            const small = n !== hub && !hub.neighbors.has(n);
            const w = small ? Math.min(116, 96*unit) : Math.min(184, 157*unit);
            const h = small ? 34 : Math.min(68, 60*unit);
            hitLabels.push({ node:n, x:n.px-w/2, y:n.py-h/2, w, h, small });
            n.halfWidth = w/2;
            n.halfHeight = h/2;
        }
        ctx.lineCap = 'round';
        for (const {source:a, target:b} of links) {
            if (direct && a !== selected && b !== selected) { continue; }
            const dir = a.px <= b.px ? 1 : -1;
            const x = a.px + dir*a.halfWidth, end = b.px - dir*b.halfWidth;
            const mid = (x+end)/2;
            const port = (from,to) => from !== hub ? from.py :
                from.py + Math.tanh((to.py-from.py)/(unit*122))*from.halfHeight*.7;
            const y = port(a,b), targetY = port(b,a);
            const incoming = b === focus;
            ctx.strokeStyle = ctx.fillStyle = incoming ? incomingColor : a === focus ? outgoingColor : '#97a7bd';
            ctx.lineWidth = incoming || a === focus ? 2 : 1.35;
            ctx.setLineDash(incoming ? [5,5] : []);
            ctx.beginPath(); ctx.moveTo(x,y);
            ctx.bezierCurveTo(mid,y,mid,targetY,end,targetY); ctx.stroke();
            ctx.setLineDash([]);
            ctx.beginPath(); ctx.moveTo(end,targetY);
            ctx.lineTo(end-dir*8,targetY-4); ctx.lineTo(end-dir*8,targetY+4); ctx.fill();
            ctx.beginPath(); ctx.arc(x,y,3.5,0,2*Math.PI); ctx.fill();
        }
        ctx.textBaseline = 'middle';
        for (const {node:n,x,y,w,h,small} of hitLabels) {
            const active = n === selected;
            const tint = active ? '#fff' : focus?.neighbors.has(n) ?
                (n.edges.some(e => e.target === focus) ? incomingColor : outgoingColor) : '#b2bace';
            const corner = small ? 17 : 16;
            ctx.save();
            ctx.shadowColor = active ? '#00000040' : '#00000030';
            ctx.shadowOffsetY = active ? 5 : 3;
            ctx.shadowBlur = active ? 16 : 10;
            ctx.fillStyle = active ? selectedColor : '#242424';
            ctx.beginPath(); ctx.roundRect(x,y,w,h,corner); ctx.fill();
            ctx.restore();
            ctx.lineWidth = n === hovered ? 1.5 : 1;
            ctx.strokeStyle = n === hovered || active ? accent : '#ffffff0e';
            ctx.stroke();
            if (active) {
                ctx.strokeStyle = accent + '40'; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.roundRect(x-4,y-4,w+8,h+8,corner+4); ctx.stroke();
            }
            const inset = unit < .95 ? 8 : 12;
            const icon = unit < .95 ? 26 : 32;
            const tx = small ? x+3 : x+inset+icon+8;
            if (!small) {
                ctx.fillStyle = active ? '#ffffff2e' : tint+'14';
                ctx.beginPath(); ctx.roundRect(x+inset,n.py-icon/2,icon,icon,10); ctx.fill();
                ctx.save();
                ctx.translate(x+inset+icon/2,n.py);
                ctx.scale(icon/42,icon/42);
                ctx.translate(-12,-12);
                ctx.strokeStyle = tint; ctx.lineWidth = 2.15; ctx.lineJoin = 'round';
                ctx.stroke(n === hub ? codeIcon : fileIcon);
                ctx.restore();
                ctx.font = '12px system-ui';
                ctx.fillStyle = active ? '#e1edff' : '#aeb4c0';
                ctx.fillText(n.path.slice(0,-n.name.length) || './',tx,n.py+10,w-(tx-x)-8);
            }
            ctx.font = small ? '500 11px system-ui' : '600 14px system-ui';
            ctx.fillStyle = active ? '#ffffff' : small ? '#c6cad5' : '#f2f3f6';
            ctx.textAlign = small ? 'center' : 'left';
            ctx.fillText(n.name,small ? n.px : tx,n.py+(small ? 0 : -8),w-(tx-x)-8);
            ctx.textAlign = 'left';
        }
        ctx.lineCap = 'butt';
    }
    function paint() {
        if (frame || !nodes.length) { return; }
        frame = requestAnimationFrame(() => {
            frame = undefined;
            if (!canvas.clientWidth) { return; }
            const accent = theme.getPropertyValue('--accent').trim();
            const selectedColor = theme.getPropertyValue('--selected').trim();
            const zoomState = [Math.round(100 * scale / fitScale), scale <= fitScale / 5, scale >= Math.max(10, fitScale * 8)];
            const zoomKey = zoomState.join(':');
            if (zoomKey !== previousZoom) { updateZoom(...zoomState); previousZoom = zoomKey; }
            ctx.clearRect(0, 0, width, height);
            const focus = selected || hovered;
            const imports = new Set();
            if (focus) {
                for (const edge of focus.edges) { if (edge.source === focus) { imports.add(edge.target); } }
            }
            hitGrid.clear();
            for (const node of nodes) {
                if (!visible(node)) { continue; }
                node.px = node.x * scale + dx;
                node.py = node.y * scale + dy;
                if (node.px >= -42 && node.py >= -42 && node.px <= width+42 && node.py <= height+42) {
                    const key = Math.floor(node.px/64) + ':' + Math.floor(node.py/64);
                    const bucket = hitGrid.get(key) ?? [];
                    bucket.push(node); hitGrid.set(key, bucket);
                }
            }
            if (lanes && scale >= .70 && width >= 480) {
                drawLanes(focus, selectedColor, accent);
                return;
            }
            // Batch ordinary edges. Draw highlighted, directed links over them.
            // Three batches retain cheap canvas drawing while showing affinity.
            for (let band = 0; !direct && band < 3; band++) {
                ctx.beginPath();
                for (const {source, target, affinity} of links) {
                    if (Math.min(2, Math.floor((affinity - .55) * 7)) !== band) { continue; }
                    if (Math.max(source.px,target.px) < 0 || Math.min(source.px,target.px) > width ||
                        Math.max(source.py,target.py) < 0 || Math.min(source.py,target.py) > height) { continue; }
                    ctx.moveTo(source.px, source.py);
                    ctx.lineTo(target.px, target.py);
                }
                ctx.strokeStyle = links.length > 500 ? ['#697b942e', '#8196b454', '#9cafd880'][band] : ['#64748580', '#899bad99', '#bbc8d6aa'][band];
                ctx.lineWidth = .8 + band * .55;
                ctx.stroke();
            }
            for (const {source, target, affinity} of (direct || links.length > 100 ? focus?.edges ?? [] : links)) {
                ctx.lineWidth = 1 + (affinity - .55) * 5;
                const angle = Math.atan2(target.py - source.py, target.px - source.px);
                const c = Math.cos(angle), s = Math.sin(angle);
                const x = target.px - (radius(target) + 3) * c, y = target.py - (radius(target) + 3) * s;
                const active = source === focus || target === focus;
                ctx.setLineDash(active && target === focus ? [4, 4] : []);
                ctx.fillStyle = ctx.strokeStyle = active ? (source === focus ? outgoingColor : incomingColor) : '#767676';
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
            ctx.setLineDash([]);
            const labels = [];
            for (const n of ranked) {
                if (!visible(n)) { continue; }
                const x = n.px, y = n.py, r = radius(n);
                if (x < -r || y < -r || x > width + r || y > height + r) { continue; }
                const active = n === selected || n === hovered;
                ctx.fillStyle = active ? selectedColor : !focus ? n.color :
                    !focus.neighbors.has(n) ? '#74808b' : imports.has(n) ? outgoingColor : incomingColor;
                ctx.beginPath(); ctx.arc(x,y,r,0,Math.PI*2); ctx.fill(); ctx.shadowBlur = 0;
                if (active) {
                    ctx.beginPath(); ctx.arc(x,y,r+6,0,Math.PI*2);
                    ctx.lineWidth = 6; ctx.strokeStyle = accent + '38'; ctx.stroke();
                    ctx.beginPath(); ctx.arc(x,y,r+2,0,Math.PI*2);
                    ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff'; ctx.stroke();
                }
                if (n === selected) { labels.unshift(n); }
                else if (active || labels.length < 180) { labels.push(n); }
            }
            hitLabels.length = 0;
            ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.textBaseline = 'middle';
            // Reserve space for the selected file and its direct connections first.
            if (focus) {
                const priority = n => n === focus ? 3 : n === hovered ? 2 : Number(focus.neighbors.has(n));
                labels.sort((a,b) => priority(b) - priority(a));
            }
            // Increase detail as the user zooms in. Leave a quiet margin around each label.
            const budget = Math.max(8, Math.floor(width * height / 24500 * Math.max(1, scale / fitScale)));
            for (const n of labels) {
                const active = n === selected || n === hovered;
                if (!active && !direct && hitLabels.length >= budget) { continue; }
                const text = n === hovered && scale > fitScale * 1.25 ? n.path : n.name;
                let measured = labelWidths.get(text);
                if (measured === undefined) { measured = ctx.measureText(text).width; labelWidths.set(text, measured); }
                const w = Math.min(width - 16, measured + 10);
                const x = Math.max(6, Math.min(width - w - 6, n.px - w / 2));
                const below = n.py + radius(n) + (active ? 10 : 5);
                const above = n.py - radius(n) - 24;
                const y = [below, above, below + 22, above - 22].find(top => top >= 30 && top < height - 20 &&
                    !hitLabels.some(b => x < b.x + b.w + 5 && x+w+5 > b.x && Math.abs(top-b.y) < 23) &&
                    !labels.some(o => o !== n && Math.abs(o.py - top - 9) < radius(o) + 9 &&
                        o.px > x - radius(o) && o.px < x+w+radius(o))) ?? (active ? Math.max(0, Math.min(height - 19, below)) : undefined);
                if (y === undefined) { continue; }
                ctx.fillStyle = active ? accent : '#121616ed';
                if (y > below + 1 || y < above - 1) {
                    ctx.beginPath(); ctx.moveTo(n.px, n.py); ctx.lineTo(x+w/2,y+9);
                    ctx.strokeStyle = '#777777'; ctx.lineWidth = .7; ctx.stroke();
                }
                ctx.beginPath(); ctx.roundRect(x,y,w,18,7); ctx.fill();
                ctx.fillStyle = active ? '#09291b' : focus && !focus.neighbors.has(n) ? '#b1bbc4' : '#f0f6fc';
                ctx.fillText(text,x+5,y+9,w-10);
                hitLabels.push({x,y,w,node:n});
            }
        });
    }
    function select(path, reveal = false) {
        const prior = selected;
        selected = nodes.find(n => n.path === path);
        recenter.disabled = focusButton.disabled = !selected;
        if (direct && selected !== prior) {
            hovered = undefined;
            if (!selected) { setDirect(false); }
            updateSummary();
            fit();
        }
        byId('selection-visibility').hidden = !path || !!selected;
        if (selected && reveal && !direct && !travel && (selected.px < 10 || selected.py < 20 || selected.px > width-10 || selected.py > height-50)) {
            center(selected);
        }
        if (selected) {
            canvas.setAttribute('aria-label', describe(selected));
        }
        paint();
    }
    function describe(node) {
        return node.path + ' · Imports ' + node.outgoing +
            ' · Imported by ' + node.incoming + ' in the visible graph.' +
            (node.related.length ? ' Closest connections: ' + node.related.slice(0, 3).map(other => other.node.path).join(', ') + '.' : '');
    }
    function findMatch(step = 1) {
        const query = find.value.trim().toLowerCase();
        if (!query) { matchPanel.hidden = true; fit(); return; }
        const matches = nodes.filter(node => node.path.toLowerCase().includes(query));
        matchPanel.hidden = false;
        for (const id of ['match-next', 'match-previous']) { byId(id).disabled = matches.length < 2; }
        if (!matches.length) { matchCount.textContent = 'No matches. Previous selection unchanged. Try another name or clear filters.'; return; }
        const exact = matches.find(node => node.path.toLowerCase() === query) ?? matches.find(node => node.name.toLowerCase() === query);
        const next = query === lastQuery ? matches[(matches.indexOf(selected) + step + matches.length) % matches.length] : exact ?? matches[0];
        lastQuery = query;
        select(next.path);
        if (!direct) { center(next, Math.max(1, fitScale)); }
        open(next.path);
        matchCount.textContent = (matches.indexOf(next) + 1) + ' of ' + matches.length + ' · ' + next.path;
    }
    byId('match-previous').onclick = () => findMatch(-1);
    byId('match-next').onclick = () => findMatch(1);
    function filterPicker() {
        const query = byId('graph-file-query').value.trim().toLowerCase();
        const matches = nodes.filter(node => node.path.toLowerCase().includes(query));
        const shown = matches.slice(0, 100);
        options.replaceChildren(...shown.map(node => new Option(node.path, node.path)));
        if (shown.some(node => node.path === selected?.path)) { options.value = selected.path; }
        byId('graph-file-count').textContent = 'Showing ' + shown.length + ' of ' + matches.length + ' matching files' +
            (matches.length > 100 ? '. Refine the path to narrow this list.' : '.');
        const list = byId('graph-file-list');
        list.replaceChildren(...shown.map(node => {
            const row = document.createElement('button');
            row.className = 'graph-picker-row'; row.type = 'button';
            const label = document.createElement('span'); label.textContent = node.path;
            const counts = document.createElement('small'); counts.textContent = 'Imports ' + node.outgoing + ' · Imported by ' + node.incoming;
            row.append(label, counts);
            row.setAttribute('aria-current', String(node === selected));
            row.onclick = () => { options.value = node.path; byId('graph-file-open').click(); };
            return row;
        }));
        options.onchange();
        byId('graph-file-open').disabled = !shown.length;
    }
    byId('graph-file-query').oninput = filterPicker;
    byId('browse-graph').onclick = () => {
        byId('graph-file-query').value = '';
        filterPicker();
        picker.showModal();
        byId('graph-file-query').focus();
    };
    options.onchange = () => {
        const node = nodes.find(node => node.path === options.value);
        byId('graph-file-relations').textContent = node ? describe(node) : 'No files match the graph filters.';
    };
    byId('graph-files-close').onclick = () => picker.close();
    byId('graph-file-open').onclick = () => { select(options.value, true); open(options.value); picker.close(); canvas.focus(); };
    search.addEventListener('submit', event => {
        event.preventDefault();
        findMatch();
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
        if (loaded) { select(current()); setDirect(direct); return; }
        const id = ++generation;
        status.textContent = 'Loading repository…';
        canvas.setAttribute('aria-busy', 'true');
        retry.hidden = true;
        retry.onclick = () => void show(fetchGraph, current);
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
            lanes = laneLayout(nodes, ranked[0], width, height);
            loaded = true;
            updateSummary();
            status.textContent = nodes.length ? '' : data.paths.length ? 'No files match these filters. Clear filters to see all files.' : 'No indexed files.';
            if (!nodes.length) { return; }
            fitted = true;
            if (lanes) { select(current()); fit(); return; }
            simulation = relationshipSimulation(nodes, graph.layoutLinks, width / (height || width || 1));
            // Bound solver work for large overviews while retaining relationship
            // distances. Never leave a continuously running simulation behind.
            if (nodes.length > 1000 || links.length > 5000) {
                simulation.tick(24);
                select(current());
                fit();
                return;
            }
            if (nodes.length <= 80 || matchMedia('(prefers-reduced-motion: reduce)').matches) { simulation.tick(95); }
            else {
                simulation.on('tick', () => fitted ? fit() : paint()).restart();
            }
            select(current());
            fit();
        } catch (error) { if (id === generation) { status.textContent = error.message; retry.hidden = false; } }
        finally { if (id === generation) { canvas.setAttribute('aria-busy', 'false'); } }
    }
    function hit(x,y, touch = false) {
        let best, distance = Infinity;
        const column = Math.floor(x/64), row = Math.floor(y/64);
        const candidates = [];
        for (let dx = -1; dx <= 1; dx++) { for (let dy = -1; dy <= 1; dy++) {
            const bucket = hitGrid.get((column+dx) + ':' + (row+dy));
            if (bucket) { candidates.push(...bucket); }
        } }
        for (const n of candidates) {
            const d = (n.px-x)**2 + (n.py-y)**2;
            if (d < distance && d <= (touch ? Math.max(22, radius(n)+6) : radius(n)+6)**2) { best = n; distance = d; }
        }
        return hitLabels.find(b => x >= b.x && x <= b.x+b.w && y >= b.y && y <= b.y+(b.h ?? 18))?.node || best;
    }
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        zoom(Math.exp(-Math.max(-200, Math.min(200, e.deltaY * (e.deltaMode ? 16 : 1))) * .003), e.offsetX, e.offsetY);
    }, { passive: false });
    function gesture() {
        const [a, b] = [...pointers.values()];
        return { x: (a.x+b.x)/2, y: (a.y+b.y)/2, distance: Math.max(1, Math.hypot(a.x-b.x,a.y-b.y)) };
    }
    canvas.addEventListener('pointerdown', e => {
        stopTravel();
        if (e.button) { return; }
        canvas.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
        if (pointers.size === 2) { pinch = gesture(); drag = undefined; return; }
        if (pointers.size > 1) { return; }
        const node = hit(e.offsetX,e.offsetY,e.pointerType === 'touch');
        drag = { id:e.pointerId, x:e.offsetX, y:e.offsetY, dx, dy, node, nx:node?.x, ny:node?.y, touch:e.pointerType === 'touch' };
    });
    canvas.addEventListener('pointermove', e => {
        if (pointers.has(e.pointerId)) { pointers.set(e.pointerId, { x:e.offsetX, y:e.offsetY }); }
        if (pointers.size >= 2) {
            const next = gesture();
            zoom(next.distance / pinch.distance, pinch.x, pinch.y);
            dx += next.x - pinch.x; dy += next.y - pinch.y;
            pinch = next; paint(); return;
        }
        if (!drag) {
            const next = hit(e.offsetX,e.offsetY);
            canvas.title = next?.path || '';
            if (next !== hovered) { hovered = next; canvas.style.cursor = hovered ? 'pointer' : 'grab'; paint(); }
            return;
        }
        if (drag.id !== e.pointerId) { return; }
        const mx = e.offsetX - drag.x, my = e.offsetY - drag.y;
        if (!drag.moved && Math.hypot(mx,my) < (drag.touch ? 10 : 4)) { return; }
        fitted = false; drag.moved = true;
        const n = drag.node;
        if (n) { n.x = n.fx = drag.nx + mx/scale; n.y = n.fy = drag.ny + my/scale; }
        else { dx = drag.dx + mx; dy = drag.dy + my; }
        paint();
    });
    function endPointer(e) {
        if (!pointers.has(e.pointerId)) { return; }
        const target = !pinch && drag?.id === e.pointerId && !drag.moved && e.type === 'pointerup' && drag.node;
        pointers.delete(e.pointerId);
        drag = undefined;
        if (pointers.size < 2) { pinch = undefined; }
        if (pointers.size === 1) {
            const [id, point] = [...pointers.entries()][0];
            drag = { id, x:point.x, y:point.y, dx, dy, moved:true, touch:true };
        }
        if (target) { select(target.path); open(target.path); announce(describe(target)); }
    }
    for (const event of ['pointerup','pointercancel','lostpointercapture']) { canvas.addEventListener(event, endPointer); }
    canvas.addEventListener('pointerleave', () => { hovered = undefined; paint(); });
    canvas.addEventListener('keydown', e => {
        if (!nodes.length) { return; }
        if (e.key === 'Enter' && selected) { inspectSelection(); }
        else if (e.key === '+' || e.key === '=') { zoom(1.25); }
        else if (e.key === '-') { zoom(.8); }
        else if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey) { center(selected); }
        else if (e.key === '0') { fit(); }
        else if (['ArrowRight','ArrowLeft'].includes(e.key)) {
            const position = selected ? nodes.indexOf(selected) : e.key === 'ArrowRight' ? -1 : 0;
            const next = nodes[(position + (e.key === 'ArrowRight' ? 1 : -1) + nodes.length) % nodes.length];
            select(next.path, true); open(next.path); announce(describe(next));
        } else { return; }
        e.preventDefault();
    });
    return { show, reset, select, zoom, fit, refit() { fitted = true; resize(); fit(); } };
}
module.exports = { network, topology, filterGraph, relationshipSimulation };
