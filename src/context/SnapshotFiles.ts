import type { ContextFile, ContextSnapshot } from './ContextIndex';

const lookups = new WeakMap<ContextFile[], {
    byPath: Map<string, ContextFile>;
    dependents: Map<string, string[]>;
    order: Map<string, number>;
}>();

export function snapshotFiles(snapshot: ContextSnapshot) {
    let lookup = lookups.get(snapshot.files);
    if (!lookup) {
        const byPath = new Map<string, ContextFile>();
        const dependents = new Map<string, string[]>();
        const order = new Map<string, number>();
        snapshot.files.forEach((file, position) => {
            byPath.set(file.path, file);
            order.set(file.path, position);
            for (const dependency of file.dependencies) {
                const paths = dependents.get(dependency) ?? [];
                paths.push(file.path);
                dependents.set(dependency, paths);
            }
        });
        lookup = { byPath, dependents, order };
        lookups.set(snapshot.files, lookup);
    }
    return lookup;
}
