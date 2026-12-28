'use strict';

// Split along the longest axis, keeping the file counts in the two halves close.
function partition(items, width = 1, height = 1) {
    if (items.length < 2) { return items[0]; }
    const total = items.reduce((sum, item) => sum + item.count, 0);
    let left = items[0].count;
    let split = 1;
    while (split < items.length - 1 && 2 * left + items[split].count < total) {
        left += items[split++].count;
    }
    const horizontal = width >= height;
    const child = (slice, scale) => partition(slice, horizontal ? width * scale : width, horizontal ? height : height * scale);
    return { horizontal, count: total, children: [child(items.slice(0, split), left / total), child(items.slice(split), 1 - left / total)] };
}

function repositoryViews({ create, host, fetchFolder, openFile, filterLanguage }) {
    let generation = 0;
    const size = count => count + (count === 1 ? ' file' : ' files');
    const colors = ['#93bcff', '#ffc47e', '#6ed7eb', '#bc9aff', '#6ce6bb', '#eb91be', '#a8b5ca'];
    function action(text, click) {
        const button = create('button', '', text);
        button.addEventListener('click', click);
        return button;
    }
    function tile(node) {
        if (node.children) {
            const group = create('div', node.horizontal ? 'split' : 'split vertical');
            for (const child of node.children) {
                const element = tile(child);
                element.style.flexGrow = String(child.count);
                group.append(element);
            }
            return group;
        }
        const label = node.path.split('/').pop() + (node.folder ? '/' : '');
        const button = action('', () => node.folder ? folder(node.path) : openFile(node.path));
        button.title = node.path + (node.folder ? ' · ' + size(node.count) : '');
        button.className = 'tile';
        button.style.setProperty('--tint', colors[node.rank % colors.length]);
        button.append(create('strong', '', label), create('small', '', node.folder ? size(node.count) : node.language));
        return button;
    }
    async function folder(path = '', offset = 0) {
        const request = ++generation;
        host.replaceChildren(create('p', '', 'Loading folder…'));
        try {
            const map = await fetchFolder(path, offset);
            if (request !== generation) { return; }
            const nav = create('nav', 'breadcrumbs');
            nav.append(action('Root', () => folder()));
            let prefix = '';
            for (const part of path.split('/').filter(Boolean)) {
                prefix = prefix ? prefix + '/' + part : part;
                const target = prefix;
                nav.append(' / ', action(part, () => folder(target)));
            }
            const items = [...map.directories.map(d => ({ ...d, folder: true })), ...map.files.map(f => ({ ...f, count: 1 }))];
            items.sort((a, b) => b.count - a.count);
            items.forEach((item, rank) => { item.rank = rank; });
            const content = create('div', 'treemap');
            if (items.length) { content.append(tile(partition(items))); }
            else { content.append('No files in this folder.'); }
            const footer = create('div', 'breadcrumbs');
            if (offset) { footer.append(action('Previous', () => folder(path, Math.max(0, offset - 100)))); }
            if (offset || map.next !== undefined) { footer.append('Entries ' + (offset + 1) + '–' + (offset + items.length)); }
            if (map.next !== undefined) { footer.append(action('Next', () => folder(path, map.next))); }
            host.replaceChildren(nav, content, footer);
        } catch (error) {
            if (request === generation) { host.replaceChildren(create('p', '', error.message), action('Retry', () => folder(path, offset))); }
        }
    }
    function languages(map) {
        generation++;
        const chart = create('section', 'language-chart');
        const donut = create('div', 'donut');
        const total = create('div');
        total.append(create('strong', '', map.total), ' files');
        donut.append(total);
        const list = create('div', 'breakdown');
        let used = 0;
        const segments = [];
        Object.entries(map.counts).sort((a,b) => b[1] - a[1]).forEach(([language, count], index) => {
            const known = ['Python', 'Java', 'Go', 'Markdown', 'TypeScript', 'JavaScript'];
            const color = known.includes(language) ? 'var(--' + language.toLowerCase() + ')' : colors[index % colors.length];
            const percent = count / map.total * 100;
            segments.push(color + ' ' + used + '% ' + (used + percent) + '%');
            used += percent;
            const button = action('', () => filterLanguage(language));
            button.style.setProperty('--tint', color);
            button.append(create('strong', '', language), create('span', '', size(count)), create('small', '', percent.toFixed(1) + '%'));
            list.append(button);
        });
        if (used < 100) { segments.push('#333333 ' + used + '% 100%'); }
        donut.style.background = 'conic-gradient(' + segments.join(',') + ')';
        chart.append(donut, list);
        host.replaceChildren(chart);
    }
    return { folder, languages, reset() { generation++; host.replaceChildren(); } };
}

module.exports = { repositoryViews, partition };
