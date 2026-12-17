import { promises as fs, type BigIntStats, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as ts from 'typescript';
import ignore from 'ignore';
import { z } from 'zod';
import { snapshotFiles } from './SnapshotFiles';
import { storageDirectory } from './Store';
import { isScriptFile, languageOf } from './Languages';
import { parseOtherSource } from './OtherParsers';
import { getGoModule, otherImportResolver } from './OtherImports';

const symbolSchema = z.object({
    name: z.string(), kind: z.string(), signature: z.string(), exported: z.boolean(),
    start: z.number().int().positive(), end: z.number().int().positive()
});
const importSiteSchema = z.object({
    specifier: z.string(), line: z.number().int().positive(), target: z.string().optional(), targets: z.array(z.string()).optional()
});
const fileSchema = z.object({
    path: z.string(), hash: z.string(), bytes: z.number(), lines: z.number(),
    kind: z.enum(['source', 'document']), symbols: z.array(symbolSchema),
    imports: z.array(z.string()), dependencies: z.array(z.string()), importSites: z.array(importSiteSchema).optional(),
    preview: z.string(), complexity: z.number(), functions: z.number(), classes: z.number(), namespace: z.string().optional()
});
const indexSchema = z.object({ version: z.literal(1), files: z.array(fileSchema) });
export type ContextFile = z.infer<typeof fileSchema>;
export type ContextSymbol = z.infer<typeof symbolSchema>;
export interface ContextSnapshot {
    version: 1;
    revision: string;
    files: ContextFile[];
    parsed: number;
    reused: number;
    skipped: number;
    unsupportedSources?: string[];
    coverage?: { unsupported: number; oversized: number; unresolved: number };
}

export const importTargets = (site: z.infer<typeof importSiteSchema>): string[] => site.targets ?? (site.target ? [site.target] : []);
const defaultIgnores = ['.git/', '.codemap/', 'node_modules/', 'dist/', 'out/', 'build/',
    'coverage/', '.next/', '.nuxt/', 'vendor/', '.venv/', '.vscode/', '.idea/',
    '*.min.js', '*.bundle.js', '*.d.ts', '*.d.mts', '*.d.cts',
    'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
const secretName = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$|\.(?:pem|key|p12|pfx)$/i;
const maxFileBytes = 512 * 1024;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const slash = (value: string) => value.split(path.sep).join('/');
const sameFile = (previous: BigIntStats | undefined, current: BigIntStats) =>
    previous?.dev === current.dev && previous.ino === current.ino && previous.size === current.size &&
    previous.mtimeNs === current.mtimeNs && previous.ctimeNs === current.ctimeNs;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const unavailable = (error: unknown) => ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code || '');

export function formatSource(file: ContextFile, lines: string[], start: number, end: number): string {
    if (start > file.lines) { throw new Error(`File has ${file.lines} lines`); }
    return `${file.path}:${start}-${Math.min(end, file.lines)} @${file.hash.slice(0, 12)}\n` +
        lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n');
}

interface IndexState {
    root: string;
    snapshot: ContextSnapshot;
    stamps: Map<string, BigIntStats>;
    cacheStamp?: BigIntStats;
}

export class ContextIndex {
    private pending: Promise<ContextSnapshot> | undefined;
    private state?: IndexState;

    constructor(readonly root: string, readonly stateRoot = root, private readonly containResolution = false, private readonly immutable = false) {}

    // Coalesce concurrent requests. Each refresh checks membership and on-disk metadata.
    refresh(): Promise<ContextSnapshot> {
        if (this.immutable && this.state) { return Promise.resolve(this.state.snapshot); }
        if (!this.pending) {
            this.pending = this.build().finally(() => { this.pending = undefined; });
        }
        return this.pending;
    }

    private async build(): Promise<ContextSnapshot> {
        const root = await fs.realpath(this.root);
        const cacheDir = await storageDirectory(this.stateRoot === this.root ? root : this.stateRoot);
        const cachePath = path.join(cacheDir, 'index.json');
        const cacheStamp = await fs.lstat(cachePath, { bigint: true }).catch(error => {
            if (!missing(error)) { throw error; }
            return undefined;
        });
        const state = this.state?.root === root ? this.state : undefined;
        let previous = state?.snapshot.files;
        let cacheCurrent = !!(state && cacheStamp?.isFile() && sameFile(state.cacheStamp, cacheStamp));
        if (!previous && cacheStamp?.isFile()) {
            try {
                const cached = indexSchema.safeParse(JSON.parse(await fs.readFile(cachePath, 'utf8')));
                if (cached.success) { previous = cached.data.files; cacheCurrent = true; }
            } catch (error) {
                if (!missing(error) && !(error instanceof SyntaxError)) { throw error; }
            }
        }
        const old = state ? snapshotFiles(state.snapshot).byPath : new Map(previous?.map(file => [file.path, file]));
        const custom = ignore();
        try { custom.add(await fs.readFile(path.join(root, '.codemapignore'), 'utf8')); }
        catch (error) { if (!missing(error)) { throw error; } }
        const defaults = ignore().add(defaultIgnores);
        const candidates: Array<{ absolute: string; relative: string }> = [];
        const stamps = new Map<string, BigIntStats>();
        const unsupportedSources: string[] = [];
        let parsed = 0, reused = 0, skipped = 0, unsupported = 0, oversized = 0;

        const walk = async (directory: string, rules: Array<{ base: string; matcher: ReturnType<typeof ignore> }>) => {
            const base = slash(path.relative(root, directory));
            let entries: Dirent[];
            try {
                if (await fs.realpath(directory) !== directory) { return; }
                entries = await fs.readdir(directory, { withFileTypes: true });
            } catch (error) {
                if (!base || !unavailable(error)) { throw error; }
                return;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            if (entries.some(entry => entry.name.toLowerCase() === '.gitignore')) {
                try {
                    const contents = await fs.readFile(path.join(directory, '.gitignore'), 'utf8');
                    rules = [...rules, { base, matcher: ignore().add(contents) }];
                } catch (error) { if (!missing(error)) { throw error; } }
            }
            for (const entry of entries) {
                const absolute = path.join(directory, entry.name);
                const relative = base ? `${base}/${entry.name}` : entry.name;
                const candidate = relative + (entry.isDirectory() ? '/' : '');
                if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()) ||
                    defaults.ignores(candidate) || custom.ignores(candidate) || secretName.test(relative)) { continue; }
                let gitIgnored = false;
                for (const rule of rules) {
                    const local = rule.base ? candidate.slice(rule.base.length + 1) : candidate;
                    const result = rule.matcher.test(local);
                    if (result.ignored) { gitIgnored = true; }
                    if (result.unignored) { gitIgnored = false; }
                }
                if (gitIgnored) { continue; }
                if (entry.isDirectory()) { await walk(absolute, rules); }
                else if (!languageOf(relative)) {
                    unsupported++;
                    // List common source extensions only. No content, dotfiles or config names.
                    if (/\.(?:rs|cs|cpp|cc|c|h|hpp|kt|swift|rb|php|scala|dart|lua|ex|exs|vue|svelte|zig|hs|clj)$/i.test(relative)
                        && !relative.split('/').some(part => part.startsWith('.'))) {
                        unsupportedSources.push(relative);
                    }
                }
                else { candidates.push({ absolute, relative }); }
            }
        };
        await walk(root, []);
        const inspect = async ({ absolute, relative }: typeof candidates[number]) => {
            try {
                const stat = await fs.lstat(absolute, { bigint: true });
                if (stat.size > maxFileBytes) { oversized++; skipped++; return; }
                if (!stat.isFile()) { skipped++; return; }
                const cached = old.get(relative);
                if (cached && sameFile(state?.stamps.get(relative), stat)) {
                    stamps.set(relative, stat);
                    reused++;
                    return cached;
                }
                // Only retain the stamp if the file stayed stable across the read.
                if (await fs.realpath(absolute) !== absolute) { skipped++; return; }
                const content = await fs.readFile(absolute, 'utf8');
                if (content.includes('\0') || Buffer.byteLength(content) > maxFileBytes) { skipped++; return; }
                if (sameFile(stat, await fs.lstat(absolute, { bigint: true }))) { stamps.set(relative, stat); }
                const digest = hash(content);
                if (cached?.hash === digest && cached.importSites) { reused++; return cached; }
                parsed++;
                return parseFile(relative, content, digest);
            } catch (error) {
                if (unavailable(error)) { skipped++; return; }
                throw error;
            }
        };
        let files: ContextFile[] = [];
        for (let start = 0; start < candidates.length; start += 32) {
            for (const file of await Promise.all(candidates.slice(start, start + 32).map(inspect))) {
                if (file) { files.push(file); }
            }
        }
        const goModule = files.some(file => languageOf(file.path) === 'Go') ? await getGoModule(root) : undefined;
        files = this.resolveImports(root, files, goModule);
        const stableFiles = previous?.length === files.length && files.every((file, position) => file === previous[position]) ? previous : undefined;
        const revision = (stableFiles && state?.snapshot.revision) ||
            hash(JSON.stringify(files.map(file => [file.path, file.hash, file.importSites]))).slice(0, 16);
        const snapshot: ContextSnapshot = { version: 1, revision, files: stableFiles ?? files, parsed, reused, skipped, unsupportedSources,
            coverage: { unsupported, oversized, unresolved: files.reduce((sum, file) =>
                sum + (file.importSites?.filter(site => !importTargets(site).length).length ?? 0), 0) } };
        let persisted = cacheStamp;
        if (!stableFiles || !cacheCurrent) {
            // Each process writes a unique temporary file; rename prevents partial cache reads.
            const temporary = path.join(cacheDir, `${randomUUID()}.tmp`);
            try {
                await fs.writeFile(temporary, JSON.stringify({ version: 1, files }), { flag: 'wx', mode: 0o600 });
                persisted = await fs.lstat(temporary, { bigint: true });
                await fs.rename(temporary, cachePath);
                const published = await fs.lstat(cachePath, { bigint: true });
                // A different process may have published in the meantime.
                persisted = published.dev === persisted.dev && published.ino === persisted.ino ? published : undefined;
            } finally { await fs.rm(temporary, { force: true }); }
        }
        this.state = { root, snapshot, stamps, cacheStamp: persisted };
        return snapshot;
    }

    private resolveImports(root: string, files: ContextFile[], goModule?: string): ContextFile[] {
        if (!files.some(file => file.imports.length || file.dependencies.length)) { return files; }
        const paths = new Set(files.map(file => file.path));
        // Rebuild project caches on refresh so config-only edits change edges.
        const projects = new Map<string, { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache }>();
        const host = this.resolutionHost(root);
        const resolveOther = otherImportResolver(files, goModule);
        const projectFor = (dir: string): { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache } => {
            const known = projects.get(dir);
            if (known) { return known; }
            if (dir !== root && !host.fileExists(path.join(dir, 'tsconfig.json'))) {
                const parent = projectFor(path.dirname(dir));
                projects.set(dir, parent);
                return parent;
            }
            const options = this.compilerOptions(root, dir);
            const project = { options, cache: ts.createModuleResolutionCache(root, value => value, options) };
            projects.set(dir, project);
            return project;
        };
        return files.map(file => {
            const resolved = new Map(file.imports.map(specifier => {
                if (!isScriptFile(file.path)) {
                    return [specifier, resolveOther(file, specifier).filter(target => target !== file.path).sort()] as const;
                }
                const { options, cache: resolutionCache } = projectFor(path.dirname(path.join(root, file.path)));
                const relative = this.resolveImport(file.path, specifier, root, options, resolutionCache, host);
                return [specifier, relative && paths.has(relative) ? [relative] : []] as const;
            }));
            const dependencies = [...new Set([...resolved.values()].flat())].sort();
            const oldSites = file.importSites ?? [];
            const importSites = oldSites.map(site => {
                const next = resolved.get(site.specifier) ?? [];
                const current = importTargets(site);
                return next.length === current.length && next.every((target, i) => target === current[i]) ? site :
                    { specifier: site.specifier, line: site.line, ...(next.length === 1 ? { target: next[0] } : next.length ? { targets: next } : {}) };
            });
            return dependencies.length === file.dependencies.length && dependencies.every((entry, i) => entry === file.dependencies[i]) &&
                importSites.every((site, i) => site === oldSites[i]) ? file : { ...file, dependencies, importSites };
        });
    }

    private resolutionHost(root: string): typeof ts.sys {
        if (!this.containResolution) { return ts.sys; }
        const contains = (file: string) => {
            const relative = path.relative(root, path.resolve(root, file));
            return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        };
        return { ...ts.sys,
            fileExists: file => contains(file) && ts.sys.fileExists(file),
            readFile: file => contains(file) ? ts.sys.readFile(file) : undefined,
            directoryExists: directory => contains(directory) && ts.sys.directoryExists(directory),
            getDirectories: directory => contains(directory) ? ts.sys.getDirectories(directory) : [],
            realpath: file => contains(file) ? ts.sys.realpath?.(file) ?? file : file
        };
    }

    private compilerOptions(root: string, dir = root): ts.CompilerOptions {
        let options: ts.CompilerOptions = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Node10 };
        const configPath = path.join(dir, 'tsconfig.json');
        const resolutionHost = this.resolutionHost(root);
        if (resolutionHost.fileExists(configPath)) {
            const config = ts.readConfigFile(configPath, resolutionHost.readFile);
            // Only compiler options are needed for resolution. The index already discovered the files.
            if (!config.error) {
                const host = { ...resolutionHost, readDirectory: () => [] };
                options = { ...options, ...ts.parseJsonConfigFileContent(config.config, host, dir, undefined, configPath).options };
            }
        }
        return options;
    }

    resolveImport(filePath: string, specifier: string, root = this.state?.root ?? this.root,
        options = this.compilerOptions(root), cache?: ts.ModuleResolutionCache, host = this.resolutionHost(root)): string | undefined {
        const resolved = ts.resolveModuleName(specifier, path.join(root, filePath), options, host, cache).resolvedModule;
        return resolved && slash(path.relative(root, resolved.resolvedFileName));
    }

    async readSource(filePath: string, start: number, end: number): Promise<string> {
        return (await this.readSourceDetails(filePath, start, end)).text;
    }

    async readSourceDetails(filePath: string, start: number, end: number, current?: ContextSnapshot): Promise<{ text: string; file: ContextFile }> {
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start >= 200) {
            throw new Error('Use a valid 1-based line range of at most 200 lines');
        }
        const snapshot = current ?? await this.refresh();
        const { content, file } = await this.readContent(filePath, snapshot);
        return { text: formatSource(file, content.split(/\r?\n/), start, end), file };
    }

    async readContent(filePath: string, snapshot: ContextSnapshot): Promise<{ content: string; file: ContextFile }> {
        const file = snapshotFiles(snapshot).byPath.get(filePath);
        if (!file) { throw new Error('Path is not in the current index (excluded, unsupported, or missing)'); }
        const root = await fs.realpath(this.root);
        const absolute = path.resolve(root, filePath);
        const prefix = root.endsWith(path.sep) ? root : root + path.sep;
        if (!absolute.startsWith(prefix) || absolute === root) {
            throw new Error('Source must be a regular file inside the project');
        }
        const stat = await fs.lstat(absolute);
        if (!stat.isFile() || stat.size > maxFileBytes || await fs.realpath(absolute) !== absolute) {
            throw new Error('Source must be a regular file inside the project');
        }
        const content = await fs.readFile(absolute, 'utf8');
        if (hash(content) !== file.hash) { throw new Error('File changed during retrieval; retry for fresh context'); }
        return { content, file };
    }
}

function parseFile(filePath: string, content: string, digest: string): ContextFile {
    const language = languageOf(filePath);
    const source = language !== 'Markdown';
    const importSites: NonNullable<ContextFile['importSites']> = [];
    const file: ContextFile = {
        path: filePath, hash: digest, bytes: Buffer.byteLength(content), lines: content.split('\n').length,
        kind: source ? 'source' : 'document', symbols: [], imports: [], dependencies: [], importSites,
        preview: '', complexity: source ? 1 : 0, functions: 0, classes: 0
    };
    if (!source) {
        const lines = content.split('\n');
        lines.forEach((line, index) => {
            const heading = /^(#{1,6})\s+(.+)/.exec(line);
            if (heading) { file.symbols.push({ name: heading[2], kind: 'heading', signature: line, exported: false, start: index + 1, end: index + 1 }); }
        });
        file.preview = content.replace(/```[\s\S]*?```/g, '').replace(/\s+/g, ' ').slice(0, 1600);
        return file;
    }
    if (language === 'Python' || language === 'Go' || language === 'Java') { return parseOtherSource(file, content, language); }
    const ast = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
    const addImport = (specifier: ts.StringLiteral) => {
        importSites.push({ specifier: specifier.text, line: ast.getLineAndCharacterOfPosition(specifier.getStart(ast)).line + 1 });
    };
    const add = (node: ts.Node, name: string, kind: string, stop: number) => {
        const start = node.getStart(ast);
        const declaration = ts.isVariableDeclaration(node) ? node.parent.parent : node;
        const exported = ts.canHaveModifiers(declaration) && !!ts.getModifiers(declaration)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
        file.symbols.push({ name, kind, exported, signature: content.slice(start, stop).replace(/\s+/g, ' ').trim().slice(0, 300),
            start: ast.getLineAndCharacterOfPosition(start).line + 1,
            end: ast.getLineAndCharacterOfPosition(node.end).line + 1 });
    };
    const visit = (node: ts.Node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            addImport(node.moduleSpecifier);
        }
        if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) &&
            ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
            addImport(node.arguments[0]);
        }
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
            node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
            addImport(node.moduleReference.expression);
        }
        if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) { file.functions++; }
        if (ts.isClassDeclaration(node)) { file.classes++; }
        if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node) || ts.isCatchClause(node) ||
            ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) ||
            (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind))) {
            file.complexity++;
        }
        if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) && node.name) {
            const parent = node.parent;
            const prefix = (ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent)) && parent.name ? parent.name.text + '.' : '';
            add(node, prefix + node.name.getText(ast), ts.SyntaxKind[node.kind], node.body?.getStart(ast) ?? node.end);
        } else if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
            const firstMember = node.members[0]?.getStart(ast) ?? node.end;
            const brace = content.indexOf('{', node.name.end);
            add(node, node.name.text, ts.SyntaxKind[node.kind], brace >= 0 && brace < firstMember ? brace : node.name.end);
        } else if (ts.isTypeAliasDeclaration(node)) {
            add(node, node.name.text, 'type', node.end);
        } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.parent.parent.parent === ast) {
            const initializer = node.initializer;
            const stop = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? initializer.body.getStart(ast) : node.name.end;
            add(node, node.name.text, 'variable', stop);
        }
        ts.forEachChild(node, visit);
    };
    visit(ast);
    file.imports = [...new Set(importSites.map(site => site.specifier))].sort();
    return file;
}
