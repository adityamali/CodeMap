import * as assert from 'node:assert/strict';
import { ProjectAnalyzer } from '../services/ProjectAnalyzer';

export async function run() {
    const analyzer = new ProjectAnalyzer();
    const { modules, metrics } = await analyzer.analyzeProjectStructure();
    assert.equal(modules.length, 4);
    assert.equal(new Set(modules.map(item => item.id)).size, 4);
    assert.equal(metrics.dependencyDepth, 1);
    assert.equal(metrics.circularDependencies, 0);
    assert.equal((await analyzer.analyzeClassStructure()).length, 2);
    assert.equal((await analyzer.analyzeComplexity()).length, 4);
    assert.equal((await analyzer.analyzeDataFlow()).edges.length, 2);
    console.log('CodeMap extension multi-root regression passed');
}
