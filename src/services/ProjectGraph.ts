import ignore from 'ignore';
import { ContextIndex } from '../context/ContextIndex';

export async function projectSources(roots: Array<{ root: string; name: string; exclude: string[]; tests: boolean }>) {
    const sources = [];
    for (const [position, folder] of roots.entries()) {
        const index = new ContextIndex(folder.root);
        const snapshot = await index.refresh();
        const excluded = ignore().add(folder.exclude);
        const files = snapshot.files.filter(file => file.kind === 'source' && !excluded.ignores(file.path) &&
            (folder.tests || !/(^|\/)(__tests__|tests?|specs?)\/|(^|\/)(test_.*|.*_test)\.[^.]+$|\.(test|spec)\./i.test(file.path)));
        const included = new Set(files.map(file => file.path));
        const prefix = roots.length > 1 ? (position + 1) + '-' + folder.name + '/' : '';
        for (const file of files) {
            sources.push({ index, snapshot, file, id: prefix + file.path,
                dependencies: file.dependencies.filter(target => included.has(target)).map(target => prefix + target) });
        }
    }
    return sources;
}

// Iterative Kosaraju traversal avoids overflowing the JS stack on long chains.
// Component order is topological, so one forward pass yields longest path depth.
export function dependencyMetrics(modules: Array<{ id: string; dependencies: string[] }>) {
    const reverse = new Map(modules.map(item => [item.id, [] as string[]]));
    const edges = new Map(modules.map(item => [item.id, item.dependencies.filter(id => reverse.has(id))]));
    const order: string[] = [];
    const seen = new Set<string>();
    for (const [from, targets] of edges) {
        for (const target of targets) { reverse.get(target)!.push(from); }
        if (seen.has(from)) { continue; }
        const stack = [{ id: from, next: 0 }];
        seen.add(from);
        while (stack.length) {
            const top = stack[stack.length - 1];
            const child = edges.get(top.id)![top.next++];
            if (child === undefined) { order.push(top.id); stack.pop(); }
            else if (!seen.has(child)) { seen.add(child); stack.push({ id: child, next: 0 }); }
        }
    }
    const groups: string[][] = [];
    const component = new Map<string, number>();
    let circularDependencies = 0, dependencyDepth = 0;
    for (const root of order.reverse()) {
        if (component.has(root)) { continue; }
        const group = [root];
        component.set(root, groups.length);
        for (const id of group) {
            for (const parent of reverse.get(id)!) {
                if (!component.has(parent)) { component.set(parent, groups.length); group.push(parent); }
            }
        }
        if (group.length > 1 || edges.get(root)!.includes(root)) { circularDependencies++; }
        groups.push(group);
    }
    const depths = groups.map(() => 0);
    for (const [from, group] of groups.entries()) {
        for (const id of group) {
            for (const target of edges.get(id)!) {
                const to = component.get(target)!;
                if (to === from) { continue; }
                depths[to] = Math.max(depths[to], depths[from] + 1);
                dependencyDepth = Math.max(dependencyDepth, depths[to]);
            }
        }
    }
    return { dependencyDepth, circularDependencies };
}
