import { z } from 'zod';
import type { ContextSnapshot } from '../context/ContextIndex';
import { languageOf, languages } from '../context/Languages';

const columns = 28;
const maxArcs = 40;
const index = z.number().int().min(0).max(columns - 1);
export const previewSchema = z.object({
    files: z.number().int().nonnegative(),
    imports: z.number().int().nonnegative(),
    language: z.enum(languages).optional(),
    arcs: z.array(z.tuple([index, index, z.number().int().positive()])).max(maxArcs),
    columns: z.number().int().min(0).max(columns)
});

// Group adjacent indexed files into a fixed number of columns. Retain only
// aggregate counts and positions, never file names or source text.
export function repositoryPreview(files: Pick<ContextSnapshot['files'][number], 'path' | 'dependencies'>[]) {
    const size = Math.min(columns, files.length);
    const positions = new Map(files.map((file, i) => [file.path, Math.floor(i * size / files.length)]));
    const counts = new Map<typeof languages[number], number>();
    const pairs = new Map<number, number>();
    let imports = 0;
    for (const file of files) {
        const language = languageOf(file.path);
        if (language) { counts.set(language, (counts.get(language) || 0) + 1); }
        const from = positions.get(file.path)!;
        for (const dependency of file.dependencies) {
            const to = positions.get(dependency);
            if (to === undefined) { continue; }
            imports++;
            if (from === to) { continue; }
            const key = Math.min(from, to) * size + Math.max(from, to);
            pairs.set(key, (pairs.get(key) || 0) + 1);
        }
    }
    // Prefer strong relationships, then wider spans when weights tie.
    const span = (key: number) => key % size - Math.floor(key / size);
    const arcs = [...pairs].sort(([a, aw], [b, bw]) => bw - aw || span(b) - span(a))
        .slice(0, maxArcs).map(([key, weight]): [number, number, number] => [Math.floor(key / size), key % size, weight]);
    return { files: files.length, imports, columns: size, arcs,
        language: [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] };
}
