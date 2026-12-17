import { importTargets, type ContextFile, type ContextSnapshot } from './ContextIndex';
import { contextUnit, type ContextUnit } from './Sessions';
import { snapshotFiles } from './SnapshotFiles';

export type GraphDirection = 'imports' | 'dependents' | 'both';

export function dependencyGraph(snapshot: ContextSnapshot, start: string, depth: number, direction: GraphDirection): ContextUnit[] {
    const { byPath, dependents } = snapshotFiles(snapshot);
    if (!byPath.has(start)) { throw new Error('Path is not in the current index'); }

    const units = new Map<string, ContextUnit>();
    const visited = new Set([start]);
    let frontier = [start];
    const addEdge = (from: ContextFile, to: ContextFile, specifier: string, line: number) => {
        const key = `import:${JSON.stringify([from.path, to.path, specifier, line])}`;
        if (units.has(key)) { return; }
        const evidence = `${from.path}:${line} @${from.hash.slice(0, 12)}`;
        units.set(key, contextUnit(key, `${from.path} → ${to.path}\n${evidence} (${JSON.stringify(specifier)})`,
            [{ path: from.path, hash: from.hash }, { path: to.path, hash: to.hash }]));
    };

    for (let hop = 0; hop < depth && frontier.length; hop++) {
        const next: string[] = [];
        const enqueue = (file: string) => {
            if (visited.has(file)) { return; }
            visited.add(file);
            next.push(file);
        };
        for (const file of frontier) {
            const source = byPath.get(file)!;
            if (direction !== 'dependents') {
                for (const site of source.importSites ?? []) {
                    for (const target of importTargets(site)) {
                        addEdge(source, byPath.get(target)!, site.specifier, site.line);
                        enqueue(target);
                    }
                }
            }
            if (direction !== 'imports') {
                for (const dependent of dependents.get(file) ?? []) {
                    const caller = byPath.get(dependent)!;
                    for (const site of caller.importSites ?? []) {
                        if (importTargets(site).includes(file)) { addEdge(caller, source, site.specifier, site.line); }
                    }
                    enqueue(dependent);
                }
            }
        }
        frontier = next;
    }
    return [...units.values()];
}
