import { z } from 'zod';
import { ContextIndex, ContextSnapshot, ContextSymbol, formatSource } from './ContextIndex';
import { contextUnit } from './Sessions';
import { snapshotFiles } from './SnapshotFiles';
import { exactIdentifiers, terms } from './retrieve';
import * as ts from 'typescript';
import { isScriptFile, languageOf } from './Languages';

export const rangeSchema = z.object({ path: z.string().min(1).max(1000), start: z.number().int().positive(), end: z.number().int().positive() })
    .refine(range => range.end >= range.start && range.end - range.start < 200, 'Ranges must contain 1–200 lines');
export type SourceRange = z.infer<typeof rangeSchema>;

export class SourceReader {
    private reads = new Map<string, ReturnType<SourceReader['read']>>();

    constructor(private index: ContextIndex, readonly snapshot: ContextSnapshot) {}

    private async read(filePath: string) {
        const { content, file } = await this.index.readContent(filePath, this.snapshot);
        return { file, lines: content.split(/\r?\n/) };
    }

    get(filePath: string) {
        let read = this.reads.get(filePath);
        if (!read) {
            read = this.read(filePath);
            this.reads.set(filePath, read);
        }
        return read;
    }

    importTarget(filePath: string, specifier: string): string | undefined {
        return snapshotFiles(this.snapshot).byPath.get(filePath)?.importSites?.find(site => site.specifier === specifier)?.target;
    }

    async units(ranges: SourceRange[]) {
        const unique = new Map(ranges.map(range => [JSON.stringify(rangeSchema.parse(range)), range]));
        return Promise.all([...unique.values()].map(async ({ path, start, end }) => {
            const { file, lines } = await this.get(path);
            return contextUnit(`source:${file.path}:${start}:${Math.min(end, file.lines)}`,
                formatSource(file, lines, start, end), [{ path: file.path, hash: file.hash }]);
        }));
    }
}

const stop = new Set(terms('the and for with how does what where this that are can from explain implementation details when after before only function return const await private public async string number boolean'));
const testPath = /(?:^|\/)(?:test|tests|__tests__|benchmarks?)(?:\/|\.)|\.(?:test|spec)\.|benchmark/i;
const scopedKinds = new Set(['MethodDeclaration', 'FunctionDeclaration', 'GetAccessor', 'SetAccessor', 'variable']);

async function prepare(reader: SourceReader, path: string, requested: Set<string>) {
    const { file, lines } = await reader.get(path);
    const words = new Set<string>();
    const lineWords = lines.map(line => {
        const matches = terms(line).filter(word => requested.has(word));
        for (const word of matches) { words.add(word); }
        return matches;
    });
    const identifiers = new Map<number, Set<string>>();
    const literals = new Map<number, Set<string>>();
    if (isScriptFile(path) && words.size) {
        const ast = ts.createSourceFile(file.path, lines.join('\n'), ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
            if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
                const matches = terms(node.text).filter(word => requested.has(word));
                if (matches.length) {
                    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line;
                    const names = identifiers.get(line) ?? new Set<string>();
                    matches.forEach(word => names.add(word)); identifiers.set(line, names);
                }
            }
            if ((ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node)) && node.text.length <= 240) {
                const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line;
                const values = literals.get(line) ?? new Set<string>();
                terms(node.text).filter(word => requested.has(word)).forEach(word => values.add(word));
                literals.set(line, values);
            }
            ts.forEachChild(node, visit);
        };
        visit(ast);
    }
    const scopes = file.symbols.filter(symbol => scopedKinds.has(symbol.kind)).sort((a, b) => a.start - b.start);
    let active: ContextSymbol[] = [];
    let nextScope = 0;
    const comment = languageOf(file.path) === 'Python' ? /^\s*#/ : /^\s*(?:\/\/|\*)/;
    const hits: Array<{ line: number; words: string[]; scope?: ContextSymbol }> = [];
    lineWords.forEach((matches, line) => {
        if (!matches.length || (file.kind === 'source' && comment.test(lines[line]))) { return; }
        const number = line + 1;
        while (nextScope < scopes.length && scopes[nextScope].start <= number) { active.push(scopes[nextScope++]); }
        active = active.filter(scope => scope.end >= number);
        let scope: ContextSymbol | undefined;
        for (const candidate of active) {
            if (!scope || candidate.end - candidate.start < scope.end - scope.start) { scope = candidate; }
        }
        hits.push({ line, words: matches, scope });
    });
    return { file, lines, words, lineWords, identifiers, literals, hits };
}

type RankedRange = SourceRange & { score: number };

// Rotate through the queries both when reading candidates and when returning evidence.
export async function discoverEvidence(reader: SourceReader, queries: string[], pathsByQuery: string[][], budget = 3000): Promise<SourceRange[]> {
    const queryWords = queries.map(query => [...new Set(terms(query).filter(word => !stop.has(word)))]);
    const requested = new Set(queryWords.flat());
    const identifiersByQuery = queries.map(exactIdentifiers);
    const { byPath } = snapshotFiles(reader.snapshot);
    const eligible = pathsByQuery.map((paths, index) => paths.filter(path => {
        const words = queryWords[index];
        const includeTests = words.includes('test') || words.includes('benchmark');
        const includeDocs = /\.mdx?\b/i.test(queries[index]) || ['doc', 'document', 'readm', 'adr'].some(word => words.includes(word));
        return (byPath.get(path)?.kind === 'source' || includeDocs) && (includeTests || !testPath.test(path));
    }));
    const paths = new Set<string>();
    for (let rank = 0; rank < Math.max(0, ...eligible.map(files => files.length)) && paths.size < 36; rank++) {
        for (const files of eligible) {
            if (files[rank] && paths.size < 36) { paths.add(files[rank]); }
        }
    }
    const corpus = new Map(await Promise.all([...paths].map(async path => [path, await prepare(reader, path, requested)] as const)));
    const rankings = queryWords.map((words, index) => {
        const candidates = eligible[index].flatMap(path => {
            const document = corpus.get(path);
            return document ? [document] : [];
        });
        const weight = words.map(word => 1 + Math.log((candidates.length + 1) /
            (1 + candidates.filter(document => document.words.has(word)).length)));
        const scored: RankedRange[] = [];
        candidates.forEach(({ file, lines, lineWords, identifiers, literals, hits }, position) => {
            const pathWords = new Set(terms(file.path));
            const moduleWords = new Set(terms(file.path.split('/').pop()!.replace(/\.[^.]+$/, '')));
            const windows = new Map<string, RankedRange>();
            for (const hit of hits) {
                if (!words.some(word => hit.words.includes(word))) { continue; }
                if (file.kind === 'source' && /^\s*(?:import\b|export\s+\{)/.test(lines[hit.line])) { continue; }
                const scope = hit.scope;
                const wholeBytes = scope ? Buffer.byteLength(JSON.stringify(formatSource(file, lines, scope.start, scope.end))) : Infinity;
                const fullScope = scope && scope.end - scope.start < 200 && wholeBytes <= Math.max(400, (budget * 4 - 600) * .6) ? scope : undefined;
                const start = fullScope?.start ?? Math.max(scope?.start ?? 1, hit.line - 8);
                const end = Math.min(fullScope?.end ?? hit.line + 17, scope?.end ?? file.lines, file.lines);
                const key = `${start}:${end}`;
                const span = new Set<string>();
                const names = new Set<string>();
                const strings = new Set<string>();
                // Rank the matching neighborhood, not every word in the expanded implementation.
                const rankStart = Math.max(scope?.start ?? 1, hit.line - 4);
                const rankEnd = Math.min(scope?.end ?? file.lines, hit.line + 7);
                for (let line = rankStart - 1; line < rankEnd; line++) {
                    for (const word of lineWords[line]) { span.add(word); }
                    for (const word of identifiers.get(line) ?? []) { names.add(word); }
                    for (const word of literals.get(line) ?? []) { strings.add(word); }
                }
                const symbolWords = new Set(terms(hit.scope?.name ?? ''));
                const exactMatches = identifiersByQuery[index].filter(identifier =>
                    new RegExp('\\b' + identifier + '\\b').test(lines.slice(rankStart - 1, rankEnd).join('\n'))).length;
                const score = (exactMatches * 40 + words.reduce((sum, word, i) => sum +
                    (span.has(word) ? weight[i] * (names.has(word) || file.kind === 'document' ? 1 : strings.has(word) ? .5 : .05) : 0) +
                    (symbolWords.has(word) ? 2 : 0) + (moduleWords.has(word) ? 2 : pathWords.has(word) ? 0.2 : 0), 0) + 0.5 / (position + 1)) *
                    (file.kind === 'source' && !scope && file.symbols.some(symbol => scopedKinds.has(symbol.kind)) ? .15 : 1) /
                    Math.sqrt(Math.max(1, scope ? (scope.end - scope.start + 1) / 32 : 1));
                if (score > (windows.get(key)?.score ?? -Infinity)) { windows.set(key, { path: file.path, start, end, score }); }
            }
            scored.push(...windows.values());
        });
        const exact = candidates.find(({ file }) => file.path.toLowerCase() === queries[index].trim().toLowerCase());
        if (exact && !scored.some(range => range.path === exact.file.path)) {
            scored.push({ path: exact.file.path, start: 1, end: Math.min(12, exact.file.lines), score: 1 });
        }
        return scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.start - b.start);
    });

    const result: SourceRange[] = [];
    const offsets = rankings.map(() => 0);
    const complete = new Set<string>();
    for (const ranking of rankings) {
        for (const candidate of ranking.slice(0, 3)) {
            if (complete.has(candidate.path) || complete.size >= 3) { continue; }
            const { file, lines } = await reader.get(candidate.path);
            if (file.classes && file.lines <= 120 && Buffer.byteLength(JSON.stringify(formatSource(file, lines, 1, file.lines))) <= Math.max(400, (budget * 4 - 600) * .6)) {
                result.push({ path: file.path, start: 1, end: file.lines }); complete.add(file.path);
            }
        }
    }
    for (let round = 0; round < 2; round++) {
        rankings.forEach((ranking, query) => {
            if (ranking[0] && complete.has(ranking[0].path)) { return; }
            if (round && ranking.slice(0, 3).some(range => complete.has(range.path))) { return; }
            while (offsets[query] < ranking.length) {
                const { path, start, end } = ranking[offsets[query]++];
                if (complete.has(path)) { continue; }
                const overlaps = result.some(previous => previous.path === path &&
                    Math.min(previous.end, end) - Math.max(previous.start, start) + 1 >=
                    Math.min(5, Math.ceil(Math.min(end - start + 1, previous.end - previous.start + 1) / 2)));
                if (!overlaps) { result.push({ path, start, end }); break; }
            }
        });
    }
    // Follow calls in every returned range, including secondary evidence that delegates the requested behavior.
    const helpers: SourceRange[] = [];
    for (const filePath of new Set(result.map(range => range.path))) {
        if (!isScriptFile(filePath)) { continue; }
        const { file, lines } = await reader.get(filePath);
        const ast = ts.createSourceFile(filePath, lines.join('\n'), ts.ScriptTarget.Latest, true);
        const imports = new Map<string, { name: string; path: string }>();
        for (const statement of ast.statements) {
            if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) { continue; }
            const target = reader.importTarget(filePath, statement.moduleSpecifier.text);
            if (!target) { continue; }
            const bindings = statement.importClause?.namedBindings;
            if (bindings && ts.isNamedImports(bindings)) {
                bindings.elements.forEach(item =>
                    imports.set(item.name.text, { name: item.propertyName?.text ?? item.name.text, path: target }));
            }
        }
        const fields = new Map<string, { name: string; path: string }>();
        const fieldTypes = (node: ts.Node) => {
            if ((ts.isPropertyDeclaration(node) || (ts.isParameter(node) && node.modifiers?.length)) &&
                ts.isIdentifier(node.name) && node.type && ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
                const owner = imports.get(node.type.typeName.text);
                if (owner) { fields.set(node.name.text, owner); }
            }
            ts.forEachChild(node, fieldTypes);
        };
        fieldTypes(ast);
        const calls = new Map<string, { name: string; path: string; owner?: string }>();
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node)) {
                const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
                if (result.some(range => range.path === filePath && range.start <= line && range.end >= line)) {
                    const expression = node.expression;
                    if (ts.isIdentifier(expression) && imports.has(expression.text)) {
                        const imported = imports.get(expression.text)!;
                        calls.set(`${imported.path}:${imported.name}`, imported);
                    } else if (ts.isPropertyAccessExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
                        expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
                        const owner = fields.get(expression.expression.name.text), name = expression.name.text;
                        if (owner) { calls.set(`${owner.path}:${owner.name}.${name}`, { name, path: owner.path, owner: owner.name }); }
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(ast);
        for (const { name, path, owner } of calls.values()) {
            const matches = (byPath.get(path)?.symbols ?? [])
                .filter(symbol => owner ? symbol.name === `${owner}.${name}` : symbol.exported && symbol.name === name);
            if (matches.length !== 1) { continue; }
            const symbol = matches[0];
            if (symbol.end - symbol.start >= 200 || result.some(range => range.path === path && range.start <= symbol.start && range.end >= symbol.end)) { continue; }
            if (!helpers.some(range => range.path === path && range.start === symbol.start && range.end === symbol.end)) {
                helpers.push({ path, start: symbol.start, end: symbol.end });
            }
            if (helpers.length >= 12) { break; }
        }
        if (helpers.length >= 12) { break; }
    }
    // Give verification helpers space before secondary discovery windows.
    return [...result.slice(0, queries.length), ...helpers, ...result.slice(queries.length)];
}
