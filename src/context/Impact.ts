import { posix as path } from 'node:path';
import * as ts from 'typescript';
import { z } from 'zod';
import { importTargets, type ContextFile, type ContextIndex, type ContextSnapshot } from './ContextIndex';
import { isScriptFile } from './Languages';
import { contextUnit, type ContextUnit } from './Sessions';
import { snapshotFiles } from './SnapshotFiles';
import { digest } from './Store';

export const impactSchema = z.object({
    path: z.string().min(1).max(1000).describe('Exact indexed project-relative source path'),
    symbol: z.string().min(1).max(300).optional().describe('Declaration name, such as verify or Auth.verify'),
    line: z.number().int().positive().optional().describe('A line in the declaration, for names with multiple declarations'),
    depth: z.number().int().min(1).max(4).default(3).describe('Maximum reverse-import hops to inspect')
}).strict();
export type ImpactInput = z.input<typeof impactSchema>;
type ImpactTarget = z.output<typeof impactSchema>;
export class ImpactScopeError extends Error {}

type ImportSite = NonNullable<ContextFile['importSites']>[number];
interface Dependent { file: ContextFile; parent?: Dependent; site?: ImportSite; depth: number }
interface CallSite { file: ContextFile; line: number; offset: number; text: string; test: boolean; owner?: ts.Symbol }

const maxFiles = 192;
const maxBytes = 4 * 1024 * 1024;
const maxCalls = 20_000;
const testFile = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$|Tests?\.java$/;
const virtualPath = (filePath: string) => path.join('/codemap', filePath);
const evidence = (file: ContextFile, line: number) => `${file.path}:${line} @${file.hash.slice(0, 12)}`;

function findDependents(anchor: ContextFile, snapshot: ContextSnapshot, depth: number): Dependent[] {
    const { byPath, dependents } = snapshotFiles(snapshot);
    const ordered: Dependent[] = [{ file: anchor, depth: 0 }];
    const visited = new Set([anchor.path]);
    for (const parent of ordered) {
        if (parent.depth >= depth) { break; }
        for (const candidate of dependents.get(parent.file.path) ?? []) {
            if (visited.has(candidate)) { continue; }
            const file = byPath.get(candidate)!;
            const site = file.importSites?.find(site => importTargets(site).includes(parent.file.path));
            if (!site) { continue; }
            visited.add(candidate);
            ordered.push({ file, site, parent, depth: parent.depth + 1 });
        }
    }
    return ordered;
}

function importChain(dependent: Dependent): { text: string; files: ContextFile[] } {
    const files = [dependent.file];
    const steps: string[] = [];
    for (let node = dependent; node.parent && node.site; node = node.parent) {
        steps.push(`${evidence(node.file, node.site.line)} → ${node.parent.file.path}`);
        files.push(node.parent.file);
    }
    return { text: steps.join('\n'), files };
}

function selectedSources(candidates: Dependent[], snapshot: ContextSnapshot) {
    const { byPath } = snapshotFiles(snapshot);
    const planned = new Map(candidates.map(({ file }) => [file.path, file]));
    const sources: ContextFile[] = [];
    let bytes = 0;
    for (const file of planned.values()) {
        if (sources.length >= maxFiles) { break; }
        if (!isScriptFile(file.path) || bytes + file.bytes > maxBytes) { continue; }
        sources.push(file);
        bytes += file.bytes;
        for (const dependency of file.dependencies) {
            if (!planned.has(dependency)) { planned.set(dependency, byPath.get(dependency)!); }
        }
    }
    return { sources, limited: sources.length < planned.size };
}

async function createProgram(index: ContextIndex, snapshot: ContextSnapshot, sources: ContextFile[]): Promise<ts.Program> {
    const contents: Array<{ content: string; file: ContextFile; name: string }> = [];
    for (let offset = 0; offset < sources.length; offset += 24) {
        const batch = sources.slice(offset, offset + 24);
        contents.push(...await Promise.all(batch.map(async file => ({ ...await index.readContent(file.path, snapshot), name: virtualPath(file.path) }))));
    }
    const files = new Map(contents.map(entry => [entry.name, entry]));
    const options: ts.CompilerOptions = { target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
        allowJs: true, types: [], noLib: true, noEmit: true };
    const host: ts.CompilerHost = {
        getSourceFile: (name, languageVersion) => {
            const entry = files.get(name);
            return entry && ts.createSourceFile(name, entry.content, languageVersion, true);
        },
        fileExists: name => files.has(name), readFile: name => files.get(name)?.content,
        getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getCurrentDirectory: () => '/codemap',
        getDefaultLibFileName: () => '', getNewLine: () => '\n', writeFile: () => undefined,
        resolveModuleNameLiterals: (literals, from) => literals.map(literal => {
            const target = files.get(from)?.file.importSites?.find(site => site.specifier === literal.text)?.target;
            const name = target && virtualPath(target);
            return { resolvedModule: name && files.has(name) ? { resolvedFileName: name, extension: path.extname(name) } : undefined };
        })
    };
    return ts.createProgram([...files.keys()], options, host);
}

function declarationName(node: ts.Node, source: ts.SourceFile): { label: string; name: ts.Identifier | ts.StringLiteral } | undefined {
    if (!(ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) ||
        ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node))) { return; }
    const name = node.name;
    if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteral(name))) { return; }
    const parent = node.parent;
    const prefix = (ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)) && parent.name ? `${parent.name.text}.` : '';
    return { label: prefix + name.getText(source), name };
}

function findSymbol(source: ts.SourceFile, checker: ts.TypeChecker, target: ImpactTarget): { symbol: ts.Symbol; line: number } {
    const matches = new Map<ts.Symbol, number>();
    const visit = (node: ts.Node) => {
        const declared = declarationName(node, source);
        if (declared && declared.label === target.symbol) {
            const first = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            const last = source.getLineAndCharacterOfPosition(node.end).line + 1;
            const symbol = checker.getSymbolAtLocation(declared.name);
            if (symbol && (target.line === undefined || (first <= target.line && target.line <= last))) { matches.set(symbol, first); }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    if (!matches.size) { throw new ImpactScopeError('Symbol was not found in the specified source file and line'); }
    if (matches.size > 1) { throw new ImpactScopeError('Symbol name is ambiguous in this file; supply a declaration line'); }
    const [[symbol, line]] = matches;
    return { symbol, line };
}

function callSymbol(node: ts.CallExpression | ts.NewExpression, checker: ts.TypeChecker): ts.Symbol | undefined {
    let expression: ts.Expression = node.expression;
    while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression) ||
        ts.isTypeAssertionExpression(expression) || ts.isSatisfiesExpression(expression)) { expression = expression.expression; }
    const name = ts.isPropertyAccessExpression(expression) ? expression.name : ts.isIdentifier(expression) ? expression : undefined;
    const symbol = name && checker.getSymbolAtLocation(name);
    if (!symbol) { return; }
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const roots = checker.getRootSymbols(resolved);
    return roots.length === 1 ? roots[0] : undefined;
}

function owningSymbol(node: ts.Node, checker: ts.TypeChecker): ts.Symbol | undefined {
    for (let parent = node.parent; parent; parent = parent.parent) {
        if (!ts.isFunctionLike(parent)) { continue; }
        if (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) {
            const variable = parent.parent;
            return ts.isVariableDeclaration(variable) && ts.isIdentifier(variable.name) ? checker.getSymbolAtLocation(variable.name) : undefined;
        }
        return parent.name && checker.getSymbolAtLocation(parent.name);
    }
}

function incomingCalls(program: ts.Program, checker: ts.TypeChecker, candidates: Dependent[]) {
    const incoming = new Map<ts.Symbol, CallSite[]>();
    let count = 0;
    for (const { file } of candidates) {
        if (count >= maxCalls) { break; }
        const source = program.getSourceFile(virtualPath(file.path));
        if (!source) { continue; }
        const test = testFile.test(file.path);
        const visit = (node: ts.Node) => {
            if (count >= maxCalls) { return; }
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                const symbol = callSymbol(node, checker);
                if (symbol) {
                    count++;
                    const offset = node.getStart(source);
                    const position = source.getLineAndCharacterOfPosition(offset);
                    const site = { file, line: position.line + 1, offset, test, text: node.expression.getText(source).slice(0, 120),
                        owner: owningSymbol(node, checker) };
                    const calls = incoming.get(symbol) ?? [];
                    calls.push(site);
                    incoming.set(symbol, calls);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return { incoming, limited: count >= maxCalls };
}

function traceTests(incoming: Map<ts.Symbol, CallSite[]>, start: ts.Symbol, depth: number): CallSite[][] {
    const queue: Array<{ symbol: ts.Symbol; chain: CallSite[] }> = [{ symbol: start, chain: [] }];
    const seen = new Set([start]);
    const chains: CallSite[][] = [];
    for (const { symbol, chain } of queue) {
        if (chain.length >= depth) { break; }
        for (const call of incoming.get(symbol) ?? []) {
            if (call.test && chain.length) { chains.push([call, ...chain]); }
            if (!call.owner || seen.has(call.owner)) { continue; }
            seen.add(call.owner);
            queue.push({ symbol: call.owner, chain: [call, ...chain] });
        }
    }
    return chains;
}

export async function changeImpact(index: ContextIndex, snapshot: ContextSnapshot, target: ImpactTarget) {
    const anchor = snapshotFiles(snapshot).byPath.get(target.path);
    if (!anchor || anchor.kind !== 'source') { throw new ImpactScopeError('Impact requires an indexed source path'); }
    if (target.symbol && !isScriptFile(anchor.path)) { throw new ImpactScopeError('For this language, omit the symbol to trace file-level dependencies and tests'); }
    if (target.line !== undefined && !target.symbol) { throw new ImpactScopeError('A declaration line requires a symbol name'); }
    const candidates = findDependents(anchor, snapshot, target.depth);
    const units: ContextUnit[] = [];
    const verifiedTests = new Set<string>();
    const relatedPaths = new Set(candidates.map(candidate => candidate.file.path));
    let limited = false;

    const unit = (key: string, text: string, files: ContextFile[]) => {
        units.push({ ...contextUnit(`impact:${digest(key)}`, text, files.map(({ path, hash }) => ({ path, hash }))), indexRevision: snapshot.revision });
    };

    if (target.symbol) {
        const selected = selectedSources(candidates, snapshot);
        const program = await createProgram(index, snapshot, selected.sources);
        const checker = program.getTypeChecker();
        const found = findSymbol(program.getSourceFile(virtualPath(anchor.path))!, checker, target);
        unit(`${anchor.path}:${target.symbol}:${found.line}`, `Declaration ${target.symbol}\n${evidence(anchor, found.line)}`, [anchor]);
        const scanned = incomingCalls(program, checker, candidates);
        limited = selected.limited || scanned.limited;
        const { incoming } = scanned;
        const calls = incoming.get(found.symbol) ?? [];
        const addCall = ({ file, line, offset, text, test }: CallSite) => {
            if (test) { verifiedTests.add(file.path); }
            unit(`${anchor.path}:${target.symbol}:${found.line}:${file.path}:${offset}`, `${test ? 'Test call' : 'Call site'} ${text} → ${target.symbol}\n` +
                `${evidence(file, line)} → ${evidence(anchor, found.line)}`, [file, anchor]);
        };
        calls.filter(call => call.test).forEach(addCall);
        for (const chain of traceTests(incoming, found.symbol, target.depth)) {
            const [test] = chain;
            if (verifiedTests.has(test.file.path)) { continue; }
            verifiedTests.add(test.file.path);
            const citations = chain.map(call => `${call.text} at ${evidence(call.file, call.line)}`);
            unit(`${anchor.path}:${target.symbol}:${found.line}:${test.file.path}:chain`, `Test call chain ${test.file.path}\n` +
                [...citations, `${target.symbol} at ${evidence(anchor, found.line)}`].join('\n→ '), [...new Set([...chain.map(call => call.file), anchor])]);
        }
        calls.filter(call => !call.test).forEach(addCall);
    }

    const dependents = candidates.slice(1).sort((a, b) => Number(testFile.test(b.file.path)) - Number(testFile.test(a.file.path)));
    for (const candidate of dependents) {
        const { file } = candidate;
        if (verifiedTests.has(file.path)) { continue; }
        const chain = importChain(candidate);
        const label = testFile.test(file.path) ? 'Test candidate via imports' : 'Dependent module';
        unit(`${anchor.path}:${file.path}`, `${label} ${file.path}\n${chain.text}`, chain.files);
    }

    return { units, relatedPaths, limited };
}
