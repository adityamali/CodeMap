import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ContextFile } from './ContextIndex';
import { languageOf } from './Languages';

export async function getGoModule(root: string): Promise<string | undefined> {
    const file = path.join(root, 'go.mod');
    try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size > 128 * 1024) { return; }
        return /^\s*module\s+"?([\w./-]+)"?(?:\s|$)/m.exec(await fs.readFile(file, 'utf8'))?.[1];
    } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; }
    }
}

export function otherImportResolver(files: ContextFile[], moduleName?: string) {
    const paths = new Set(files.map(file => file.path));
    const goPackages = new Map<string, string[]>();
    const javaPackages = new Map<string, string[]>();
    const javaTypes = new Map<string, string>();
    const append = (lookup: Map<string, string[]>, key: string, filePath: string) => {
        const values = lookup.get(key) ?? [];
        values.push(filePath);
        lookup.set(key, values);
    };
    for (const file of files) {
        const language = languageOf(file.path);
        if (language === 'Go' && moduleName && !file.path.endsWith('_test.go')) {
            append(goPackages, path.posix.join(moduleName, path.posix.dirname(file.path)), file.path);
        } else if (language === 'Java' && file.namespace) {
            append(javaPackages, file.namespace, file.path);
            for (const symbol of file.symbols) {
                if (symbol.kind !== 'MethodDeclaration') { javaTypes.set(`${file.namespace}.${symbol.name}`, file.path); }
            }
        }
    }

    const pythonModule = (source: string, specifier: string): string[] => {
        const relative = /^\.+/.exec(specifier)?.[0].length ?? 0;
        const module = specifier.slice(relative).split('.').join('/');
        let parent = path.posix.dirname(source);
        for (let level = 1; level < relative; level++) {
            if (parent === '.') { return []; }
            parent = path.posix.dirname(parent);
        }
        const roots = relative ? [parent] : ['.', 'src'];
        for (const root of roots) {
            const base = path.posix.join(root, module);
            const target = [`${base}.py`, `${base}.pyi`, `${base}/__init__.py`, `${base}/__init__.pyi`].find(candidate => paths.has(candidate));
            if (target) { return [target]; }
        }
        return [];
    };

    return (file: ContextFile, specifier: string): string[] => {
        const language = languageOf(file.path);
        if (language === 'Python') { return pythonModule(file.path, specifier); }
        if (language === 'Go') { return goPackages.get(specifier) ?? []; }
        if (language === 'Java') {
            const wildcard = specifier.endsWith('.*');
            const name = wildcard ? specifier.slice(0, -2) : specifier;
            const type = javaTypes.get(name) ?? (!wildcard ? javaTypes.get(name.slice(0, name.lastIndexOf('.'))) : undefined);
            return type ? [type] : wildcard ? javaPackages.get(name) ?? [] : [];
        }
        return [];
    };
}
