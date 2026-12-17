const assert = require('node:assert/strict');
const { test } = require('node:test');
const { partition, repositoryViews } = require('../repositoryViews.cjs');

test('treemap preserves every file and weights each split by indexed file count', () => {
    const items = Array.from({ length: 100 }, (_, id) => ({ id, count: id === 0 ? 900 : 1 }));
    const root = partition(items);
    function leaves(node) {
        if (!node.children) { return [node]; }
        assert.equal(node.children.length, 2);
        assert.equal(node.count, node.children[0].count + node.children[1].count);
        return node.children.flatMap(leaves);
    }
    assert.equal(root.count, 999);
    assert.equal(root.children[0], items[0]);
    assert.deepEqual(leaves(root), items);
    assert.equal(partition([]), undefined);
});

test('late folder responses cannot replace another view or workspace', async () => {
    let finish;
    const host = { replaceChildren(...children) { this.children = children; } };
    const views = repositoryViews({
        host, create: () => ({}),
        fetchFolder: () => new Promise(resolve => { finish = resolve; })
    });
    const pending = views.folder();
    views.reset();
    finish({ files: [], directories: [] });
    await pending;
    assert.deepEqual(host.children, []);
});

test('network preserves edge directions and distinct file paths including disconnected nodes', () => {
    const { topology } = require('../network.cjs');
    const { nodes, links, groups } = topology({
        paths: ['src/a.ts', 'src/b.ts', 'lib/b.ts', 'README.md'],
        imports: [[1, 2], [0], [], []]
    });
    assert.equal(nodes.length, 4);
    assert.equal(nodes[3].neighbors.size, 0);
    assert.equal(nodes[0].neighbors.size, 2);
    assert.equal(nodes[1].color, groups.get('src'));
    assert.notEqual(nodes[1].color, nodes[2].color);
    assert.deepEqual(links.map(({ source, target }) => [source.path, target.path]), [
        ['src/a.ts', 'src/b.ts'], ['src/a.ts', 'lib/b.ts'], ['src/b.ts', 'src/a.ts']
    ]);
});

test('graph filtering remaps directed edges while retaining isolated matches', () => {
    const { filterGraph } = require('../network.cjs');
    const graph = filterGraph({ paths: ['lib/a.ts', 'src/a.ts', 'src/b.js', 'src/c.ts', 'src/d.ts'],
        imports: [[], [0, 2, 3], [3], [], []],
        languages: ['TS', 'TS', 'JS', 'TS', 'TS'] }, 'src/', 'TS');
    assert.deepEqual(graph.paths, ['src/a.ts', 'src/c.ts', 'src/d.ts']);
    assert.deepEqual(graph.imports, [[1], [], []]);
});
