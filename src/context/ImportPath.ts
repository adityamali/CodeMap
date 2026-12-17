export const maxImportHops = 12;

export function findImportPath(imports: (file: string) => readonly string[], from: string, to: string): string[] | null {
    const previous = new Map<string, string | undefined>([[from, undefined]]);
    const queue = [{ path: from, depth: 0 }];
    for (let index = 0; index < queue.length; index++) {
        const { path, depth } = queue[index];
        if (path === to) {
            const chain = [];
            for (let step: string | undefined = to; step !== undefined; step = previous.get(step)) { chain.push(step); }
            return chain.reverse();
        }
        if (depth === maxImportHops) { continue; }
        for (const target of imports(path)) {
            if (previous.has(target)) { continue; }
            previous.set(target, path);
            queue.push({ path: target, depth: depth + 1 });
        }
    }
    return null;
}
