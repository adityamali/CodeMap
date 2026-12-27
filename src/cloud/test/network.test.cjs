const assert = require('node:assert/strict');
const { test } = require('node:test');
const { topology, filterGraph, relationshipSimulation } = require('../network.cjs');

function graph(imports) {
    return topology({ paths: imports.map((_, id) => 'src/file' + id + '.ts'), imports });
}

test('mutual imports and shared neighbors strengthen affinity without changing directed imports', () => {
    const { nodes, links, layoutLinks } = graph([[1, 2, 3], [0, 2], [0, 1], [], []]);
    assert.equal(links.length, 7);
    assert.equal(nodes[0].incoming, 2);
    assert.equal(nodes[0].outgoing, 3);
    // Reciprocal imports share one spring; inferred connections remain separate.
    assert.equal(layoutLinks.filter(edge => edge.source.neighbors.has(edge.target)).length, 4);
    const affinity = (a, b) => links.find(edge => edge.source === nodes[a] && edge.target === nodes[b]).affinity;
    assert.ok(affinity(0, 1) > affinity(0, 3));
    assert.ok(affinity(1, 2) > affinity(0, 1));
    assert.equal(affinity(0, 1), affinity(1, 0));
    assert.deepEqual(nodes[4].related, []);
    assert.equal(nodes[0].related[0].node, nodes[1]);
    for (const edge of layoutLinks) { assert.ok(edge.affinity > 0 && edge.affinity <= 1); }
});

test('files sharing dependencies cluster without inventing import arrows or counts', () => {
    const { nodes, links, layoutLinks } = graph([[2, 3], [2, 3], [], [], []]);
    const shared = layoutLinks.find(edge => edge.source === nodes[0] && edge.target === nodes[1]);
    assert.ok(shared);
    assert.ok(shared.affinity < Math.min(...links.map(edge => edge.affinity)));
    assert.equal(links.length, 4);
    assert.equal(nodes[0].incoming, 0);
    assert.equal(nodes[0].outgoing, 2);
    assert.equal(nodes[0].neighbors.has(nodes[1]), false);
    assert.equal(nodes[4].related.length, 0);
});

test('broad utility hubs do not create pairwise similarity springs', () => {
    const imports = Array.from({ length: 2000 }, (_, id) => id ? [0] : []);
    const { nodes, links, layoutLinks } = graph(imports);
    assert.equal(layoutLinks.length, links.length);
    assert.equal(nodes[1].related.length, 1);
    assert.equal(nodes[1].related[0].node, nodes[0]);
});

test('weighted layout settles strong connections nearer and retains isolated files', () => {
    const { nodes, layoutLinks } = graph([[1, 2, 3], [0, 2], [0, 1], [], []]);
    const simulation = relationshipSimulation(nodes, layoutLinks);
    simulation.tick(95);
    const distance = (a, b) => Math.hypot(nodes[a].x - nodes[b].x, nodes[a].y - nodes[b].y);
    assert.ok(distance(0, 1) < distance(0, 3));
    assert.ok(distance(0, 2) < distance(0, 3));
    for (const node of nodes) { assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y)); }
    simulation.stop();
});

test('affinity is recomputed from visible files when a shared dependency is filtered out', () => {
    const data = { paths: ['src/a.ts', 'src/b.ts', 'lib/common.ts'], imports: [[2], [2], []], languages: ['TS', 'TS', 'TS'] };
    assert.equal(topology(data).layoutLinks.length, 3);
    const filtered = topology(filterGraph(data, 'src/', ''));
    assert.equal(filtered.nodes.length, 2);
    assert.equal(filtered.layoutLinks.length, 0);
    assert.equal(filtered.nodes[0].related.length, 0);
});

test('self imports retain counts without creating self attraction', () => {
    const { nodes, links, layoutLinks } = graph([[0], []]);
    assert.equal(links.length, 1);
    assert.equal(nodes[0].incoming, 1);
    assert.equal(nodes[0].outgoing, 1);
    assert.equal(layoutLinks.length, 0);
    assert.deepEqual(nodes[0].related, []);
});
