import { z } from 'zod';
import { ContextIndex, ContextSnapshot } from './ContextIndex';
import { contextUnit, ContextUnit } from './Sessions';
import { terms } from './retrieve';
import * as ts from 'typescript';

export const rangeSchema = z.object({ path: z.string().min(1).max(1000), start: z.number().int().positive(), end: z.number().int().positive() })
    .refine(range => range.end >= range.start && range.end - range.start < 200, 'Ranges must contain 1–200 lines');
export type SourceRange = z.infer<typeof rangeSchema>;

export async function sourceUnits(index: ContextIndex, snapshot: ContextSnapshot, ranges: SourceRange[]): Promise<ContextUnit[]> {
    const unique = new Map(ranges.map(range => [JSON.stringify(rangeSchema.parse(range)), range]));
    return Promise.all([...unique.values()].map(async range => {
        const { text, file } = await index.readSourceDetails(range.path, range.start, range.end, snapshot);
        return contextUnit(`source:${file.path}:${range.start}:${Math.min(range.end, file.lines)}`, text, [{ path: file.path, hash: file.hash }]);
    }));
}

// Rank overlapping source windows by query coverage and corpus rarity; keep actual lines, never generated summaries.
export async function discoverEvidence(index: ContextIndex, snapshot: ContextSnapshot, queries: string[], paths: string[], primaryPaths: string[] = []): Promise<SourceRange[]> {
    const stop = new Set(terms('the and for with how does what where this that are can from explain implementation details when after before only function return const await private public async string number boolean'));
    const requestedWords = new Set(terms(queries.join(' ')));
    const includeTests = requestedWords.has('test') || requestedWords.has('benchmark');
    const includeDocs = requestedWords.has('doc') || requestedWords.has('document') || requestedWords.has('readm') || requestedWords.has('adr');
    const eligible = new Set(snapshot.files.filter(file => (file.kind === 'source' || includeDocs) &&
        (includeTests || !/(?:^|\/)(?:test|tests|__tests__|benchmarks?)(?:\/|\.)|\.(?:test|spec)\.|benchmark/i.test(file.path))).map(file => file.path));
    const documents = await Promise.all([...new Set(paths)].filter(filePath => eligible.has(filePath)).slice(0, 24).map(async filePath => {
        const { content, file } = await index.readContent(filePath, snapshot);
        const lines = content.split(/\r?\n/), codeWords = lines.map(() => new Set<string>());
        const starts = [0]; for (let index = 0; index < content.length; index++) { if (content[index] === '\n') { starts.push(index + 1); } }
        const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, content);
        let line = 0, token = scanner.scan();
        while (token !== ts.SyntaxKind.EndOfFileToken) {
            while (line + 1 < starts.length && scanner.getTokenPos() >= starts[line + 1]) { line++; }
            if (token === ts.SyntaxKind.Identifier || token === ts.SyntaxKind.PrivateIdentifier) { terms(scanner.getTokenText()).forEach(word => codeWords[line].add(word)); }
            token = scanner.scan();
        }
        return { file, lines, codeWords, words: new Set(terms(content)) };
    }));
    const result: SourceRange[] = [];
    const complete = new Set<string>();
    for (const filePath of [...new Set(primaryPaths)].slice(0, 3)) {
        const document = documents.find(document => document.file.path === filePath);
        if (document && document.lines.length <= 350) {
            // A complete small implementation can cost less than another model/tool round trip.
            for (let start = 1; start <= document.lines.length; start += 80) { result.push({ path: filePath, start, end: Math.min(document.lines.length, start + 79) }); }
            complete.add(filePath);
        }
    }
    for (const query of queries) {
        const words = [...new Set(terms(query).filter(word => !stop.has(word)))];
        if (!words.length) { continue; }
        const weight = new Map(words.map(word => [word, 1 + Math.log((documents.length + 1) / (1 + documents.filter(document => document.words.has(word)).length))]));
        const scored: Array<SourceRange & { score: number }> = [];
        for (const { file, lines, codeWords } of documents) {
            if (complete.has(file.path)) { continue; }
            const hits = lines.map((line, lineIndex) => ({ lineIndex, words: new Set(terms(line)), line }))
                .filter(hit => !/^\s*(?:\/\/|\*|import\b)/.test(hit.line) && words.some(word => hit.words.has(word)));
            for (const hit of hits) {
                const scope = file.symbols.filter(symbol => ['MethodDeclaration', 'FunctionDeclaration', 'GetAccessor', 'SetAccessor', 'variable'].includes(symbol.kind) && symbol.start <= hit.lineIndex + 1 && symbol.end >= hit.lineIndex + 1)
                    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
                if (file.kind === 'source' && file.symbols.length && !scope) { continue; }
                const start = Math.max(scope?.start ?? 1, hit.lineIndex - 5), end = Math.min(scope?.end ?? lines.length, hit.lineIndex + 8);
                const span = new Set(terms(lines.slice(start - 1, end).join('\n')));
                const identifiers = new Set(codeWords.slice(start - 1, end).flatMap(words => [...words]));
                const coverage = words.filter(word => span.has(word));
                const names = new Set(terms(file.path + ' ' + (scope?.name ?? '')));
                const score = coverage.reduce((sum, word) => sum + weight.get(word)! * (identifiers.has(word) || file.kind === 'document' ? 1 : .12), 0) + words.filter(word => names.has(word)).length * .6;
                scored.push({ path: file.path, start, end, score });
            }
        }
        scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.start - b.start);
        if (primaryPaths.length && primaryPaths.every(filePath => complete.has(filePath))) { continue; }
        let admitted = 0;
        for (const span of scored) {
            if (admitted >= 3) { break; }
            if (result.some(previous => previous.path === span.path && Math.min(previous.end, span.end) - Math.max(previous.start, span.start) > 4)) { continue; }
            result.push({ path: span.path, start: span.start, end: span.end });
            admitted++;
        }
    }
    return result.slice(0, 18);
}
