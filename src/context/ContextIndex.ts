import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as ts from 'typescript';
import ignore from 'ignore';
import { z } from 'zod';

const symbolSchema = z.object({
    name: z.string(), kind: z.string(), signature: z.string(), exported: z.boolean(),
    start: z.number().int().positive(), end: z.number().int().positive()
});
const fileSchema = z.object({
    path: z.string(), hash: z.string(), bytes: z.number(), lines: z.number(),
    kind: z.enum(['source', 'document']), symbols: z.array(symbolSchema),
    imports: z.array(z.string()), dependencies: z.array(z.string()),
    preview: z.string(), complexity: z.number(), functions: z.number(), classes: z.number()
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
}

const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const supportedExtension = /\.(?:[cm]?[jt]s|[jt]sx|md|mdx)$/i;
const defaultIgnores = ['.git/', '.codemap/', 'node_modules/', 'dist/', 'out/', 'build/',
    'coverage/', '.next/', '.nuxt/', 'vendor/', '.venv/', '.vscode/', '.idea/',
    '*.min.js', '*.bundle.js', '*.d.ts', '*.d.mts', '*.d.cts',
    'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
const secretName = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$|\.(?:pem|key|p12|pfx)$/i;
const maxFileBytes = 512 * 1024;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const slash = (value: string) => value.split(path.sep).join('/');

export class ContextIndex {
    private pending: Promise<ContextSnapshot> | undefined;

    constructor(readonly root: string) {}

    // Coalesce concurrent requests; each new request checks on-disk content again.
    refresh(): Promise<ContextSnapshot> {
        if (!this.pending) {
            this.pending = this.build().finally(() => { this.pending = undefined; });
        }
        return this.pending;
    }

    private async build(): Promise<ContextSnapshot> {
        const root = await fs.realpath(this.root);
        const cacheDir = path.join(root, '.codemap');
        await fs.mkdir(cacheDir, { recursive: true });
        if ((await fs.lstat(cacheDir)).isSymbolicLink()) {
            throw new Error('.codemap must be a directory inside the project, not a symlink');
        }
        const cachePath = path.join(cacheDir, 'index.json');
        let previous: ContextFile[] = [];
        try {
            if (!(await fs.lstat(cachePath)).isSymbolicLink()) {
                const cached = indexSchema.safeParse(JSON.parse(await fs.readFile(cachePath, 'utf8')));
                if (cached.success) { previous = cached.data.files; }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
                throw error;
            }
        }
        const old = new Map(previous.map(file => [file.path, file]));
        const custom = ignore();
        try { custom.add(await fs.readFile(path.join(root, '.codemapignore'), 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
        const defaults = ignore().add(defaultIgnores);
        const files: ContextFile[] = [];
        let parsed = 0, reused = 0, skipped = 0;

        const walk = async (directory: string, rules: Array<{ base: string; matcher: ReturnType<typeof ignore> }>) => {
            const base = slash(path.relative(root, directory));
            try {
                const contents = await fs.readFile(path.join(directory, '.gitignore'), 'utf8');
                rules = [...rules, { base, matcher: ignore().add(contents) }];
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
            const entries = (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                const absolute = path.join(directory, entry.name);
                const relative = slash(path.relative(root, absolute));
                const candidate = relative + (entry.isDirectory() ? '/' : '');
                let gitIgnored = false;
                for (const rule of rules) {
                    const local = rule.base ? candidate.slice(rule.base.length + 1) : candidate;
                    const result = rule.matcher.test(local);
                    if (result.ignored) { gitIgnored = true; }
                    if (result.unignored) { gitIgnored = false; }
                }
                if (entry.isSymbolicLink() || defaults.ignores(candidate) || custom.ignores(candidate) || gitIgnored || secretName.test(relative)) {
                    continue;
                }
                if (entry.isDirectory()) { await walk(absolute, rules); continue; }
                if (!entry.isFile() || !supportedExtension.test(relative)) { continue; }
                try {
                    if ((await fs.stat(absolute)).size > maxFileBytes) { skipped++; continue; }
                    // Check real paths again to reject a directory replaced with a symlink during scanning.
                    if (await fs.realpath(absolute) !== absolute) { skipped++; continue; }
                    const content = await fs.readFile(absolute, 'utf8');
                    if (content.includes('\0') || Buffer.byteLength(content) > maxFileBytes) { skipped++; continue; }
                    const digest = hash(content);
                    const cached = old.get(relative);
                    if (cached?.hash === digest) { files.push(cached); reused++; }
                    else { files.push(parseFile(relative, content, digest)); parsed++; }
                } catch (error) {
                    if (['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code || '')) { skipped++; }
                    else { throw error; }
                }
            }
        };
        await walk(root, []);
        const byPath = new Map(files.map(file => [file.path, file]));
        let options: ts.CompilerOptions = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Node10 };
        const configPath = path.join(root, 'tsconfig.json');
        if (ts.sys.fileExists(configPath)) {
            const config = ts.readConfigFile(configPath, ts.sys.readFile);
            if (!config.error) { options = { ...options, ...ts.parseJsonConfigFileContent(config.config, ts.sys, root).options }; }
        }
        const resolutionCache = ts.createModuleResolutionCache(root, value => value, options);
        for (const file of files) {
            file.dependencies = [...new Set(file.imports.flatMap(specifier => {
                const resolved = ts.resolveModuleName(specifier, path.join(root, file.path), options, ts.sys, resolutionCache).resolvedModule;
                const relative = resolved && slash(path.relative(root, resolved.resolvedFileName));
                return relative && byPath.has(relative) ? [relative] : [];
            }))].sort();
        }
        const revision = hash(JSON.stringify(files.map(file => [file.path, file.hash, file.dependencies]))).slice(0, 16);
        const snapshot: ContextSnapshot = { version: 1, revision, files, parsed, reused, skipped };
        // Each process writes a unique temporary file; rename prevents partial cache reads.
        const temporary = path.join(cacheDir, `${randomUUID()}.tmp`);
        try {
            await fs.writeFile(temporary, JSON.stringify({ version: 1, files }), { flag: 'wx', mode: 0o600 });
            await fs.rename(temporary, cachePath);
        } finally { await fs.rm(temporary, { force: true }); }
        return snapshot;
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
        if (start > file.lines) { throw new Error(`File has ${file.lines} lines`); }
        const text = `${file.path}:${start}-${Math.min(end, file.lines)} @${file.hash.slice(0, 12)}\n` +
            content.split(/\r?\n/).slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n');
        return { text, file };
    }

    async readContent(filePath: string, snapshot: ContextSnapshot): Promise<{ content: string; file: ContextFile }> {
        const file = snapshot.files.find(item => item.path === filePath);
        if (!file) { throw new Error('Path is not in the current index (excluded, unsupported, or missing)'); }
        const root = await fs.realpath(this.root);
        const absolute = path.resolve(root, filePath);
        if (!absolute.startsWith(root + path.sep) || await fs.realpath(absolute) !== absolute) {
            throw new Error('Source must be a regular file inside the project');
        }
        const content = await fs.readFile(absolute, 'utf8');
        if (hash(content) !== file.hash) { throw new Error('File changed during retrieval; retry for fresh context'); }
        return { content, file };
    }
}

function parseFile(filePath: string, content: string, digest: string): ContextFile {
    const source = sourceExtension.test(filePath);
    const file: ContextFile = {
        path: filePath, hash: digest, bytes: Buffer.byteLength(content), lines: content.split('\n').length,
        kind: source ? 'source' : 'document', symbols: [], imports: [], dependencies: [],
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
    const ast = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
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
            file.imports.push(node.moduleSpecifier.text);
        }
        if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) &&
            ((ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
            file.imports.push(node.arguments[0].text);
        }
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
            node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
            file.imports.push(node.moduleReference.expression.text);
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
    file.imports = [...new Set(file.imports)].sort();
    return file;
}
