import { posix as path } from 'node:path';
import type { CompilerOptions } from 'typescript';
import type { ContextFile } from './ContextIndex';
import { languageOf } from './Languages';

// Resolve only to indexed paths. External packages, computed paths, and
// ambiguous definitions stay unresolved instead of creating speculative edges.
export function sourceImportResolver(files: ContextFile[]) {
    const paths = new Set(files.map(file => file.path));
    const definitions = new Map<string, Set<string>>();
    const packages = new Map<string, Set<string>>();
    const add = (map: Map<string, Set<string>>, name: string, file: string) => {
        const values = map.get(name) ?? new Set();
        values.add(file); map.set(name, values);
    };
    for (const file of files) {
        const language = languageOf(file.path)!;
        if (file.namespace) { add(packages, language + ':' + file.namespace, file.path); }
        for (const symbol of file.symbols) {
            if (['ClassDeclaration', 'InterfaceDeclaration', 'sql'].includes(symbol.kind)) {
                const name = file.namespace ? file.namespace + (language === 'PHP' ? '\\' : '.') + symbol.name : symbol.name;
                add(definitions, language + ':' + (language === 'SQL' ? name.toLowerCase() : name), file.path);
                if (language === 'SQL') { add(definitions, 'SQL:' + name.split('.').pop()!.toLowerCase(), file.path); }
            }
        }
    }
    const unique = (values?: Set<string>) => values?.size === 1 ? [...values] : [];
    const first = (candidates: string[]) => {
        const result = candidates.map(candidate => path.normalize(candidate)).find(candidate => paths.has(candidate));
        return result ? [result] : [];
    };
    const webExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro', '.css', '.scss', '.sass', '.less'];
    const resolveWeb = (base: string, styleOnly: boolean) => {
        const extensions = styleOnly ? ['.css', '.scss', '.sass', '.less'] : webExtensions;
        const extension = path.extname(base);
        const candidates = [base];
        if (!extension) {
            candidates.push(...extensions.map(ext => base + ext), ...extensions.map(ext => path.join(base, 'index' + ext)));
        }
        if (/\.(?:scss|sass|less)$/.test(extension) || !extension) {
            const partial = path.join(path.dirname(base), '_' + path.basename(base));
            candidates.push(partial, ...['.scss', '.sass', '.less'].map(ext => partial + ext));
        }
        return first(candidates);
    };
    return (file: ContextFile, raw: string, options?: CompilerOptions, baseUrl = '.'): string[] => {
        const language = languageOf(file.path)!;
        const parent = path.dirname(file.path);
        const styleOnly = language === 'CSS' || !!file.importSites?.some(site => site.specifier === raw && site.kind === 'style');
        const web = (base: string) => resolveWeb(base, styleOnly);
        if (raw.startsWith('view:')) {
            const view = raw.slice(5);
            if (language === 'PHP') { return first(['resources/views/' + view.replace(/\./g, '/') + '.blade.php']); }
            const base = view.replace(/^~?\//, '').replace(/\.cshtml$/, '');
            const exact = first([path.join(parent, base + '.cshtml'), 'Views/Shared/' + base + '.cshtml', base + '.cshtml']);
            if (exact.length) { return exact; }
            const matches = files.filter(candidate => candidate.path.endsWith('/' + base + '.cshtml'));
            return matches.length === 1 ? [matches[0].path] : [];
        }
        if (['C#', 'Kotlin', 'PHP', 'Razor'].includes(language)) {
            const key = (language === 'Razor' ? 'C#' : language) + ':' + raw;
            const type = unique(definitions.get(key));
            if (type.length) { return type; }
            const members = packages.get(key.replace(/\.\*$/, ''));
            if (members) { return [...members]; }
        }
        if (language === 'SQL') {
            const definition = unique(definitions.get('SQL:' + raw.toLowerCase()));
            if (definition.length) { return definition; }
        }
        if (language === 'Rust') {
            if (raw.startsWith('./')) {
                const stem = path.basename(file.path, '.rs');
                const base = ['lib', 'main', 'mod'].includes(stem) ? parent : path.join(parent, stem);
                return first([path.join(base, raw.slice(2) + '.rs'), path.join(base, raw.slice(2), 'mod.rs')]);
            }
            const parts = raw.split('::');
            let base: string;
            if (parts[0] === 'crate') {
                parts.shift();
                const src = file.path.lastIndexOf('src/');
                base = src >= 0 ? file.path.slice(0, src + 3) : '.';
            } else if (parts[0] === 'self' || parts[0] === 'super') {
                const stem = path.basename(file.path, '.rs');
                base = ['lib', 'main', 'mod'].includes(stem) ? parent : path.join(parent, stem);
                if (parts[0] === 'self') { parts.shift(); }
                while (parts[0] === 'super') { base = path.dirname(base); parts.shift(); }
            } else { return []; }
            while (parts.length) {
                const candidate = path.join(base, ...parts);
                const target = first([candidate + '.rs', path.join(candidate, 'mod.rs')]);
                if (target.length) { return target; }
                parts.pop();
            }
            return [];
        }
        if (language === 'C' || language === 'C++') {
            const local = first([path.join(parent, raw), raw, path.join('include', raw), path.join('src', raw)]);
            if (local.length) { return local; }
            const suffix = files.filter(candidate => candidate.path.endsWith('/' + raw));
            return suffix.length === 1 ? [suffix[0].path] : [];
        }
        if (language === 'PowerShell') {
            const specifier = raw.replace(/^\$PSScriptRoot[\\/]/i, './').replace(/\\/g, '/');
            if (specifier.includes('$')) { return []; }
            return first([path.join(parent, specifier), specifier, path.join(parent, specifier + '.psm1')]);
        }
        if (['Shell', 'PHP', 'SQL'].includes(language)) {
            if (raw.includes('$')) { return []; }
            return first([path.join(parent, raw), raw]);
        }
        if (!['JavaScript', 'TypeScript', 'HTML', 'CSS', 'Vue', 'Svelte', 'Astro', 'Markdown'].includes(language)) { return []; }
        const specifier = raw.replace(/[?#].*$/, '');
        if (!specifier || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(specifier)) { return []; }
        if (specifier.startsWith('.')) { return web(path.join(parent, specifier)); }
        if (specifier.startsWith('/')) {
            const root = specifier.slice(1);
            return first([root, 'public/' + root, 'static/' + root]);
        }
        let matchedAlias = false;
        for (const [alias, replacements] of Object.entries(options?.paths ?? {})) {
            const star = alias.indexOf('*');
            const matches = star < 0 ? alias === specifier : specifier.length >= alias.length - 1 && specifier.startsWith(alias.slice(0, star)) && specifier.endsWith(alias.slice(star + 1));
            if (!matches) { continue; }
            matchedAlias = true;
            const capture = star < 0 ? '' : specifier.slice(star, specifier.length - (alias.length - star - 1));
            for (const replacement of replacements) {
                const target = web(path.join(baseUrl, replacement.replace('*', capture)));
                if (target.length) { return target; }
            }
        }
        if (matchedAlias) { return []; }
        // Native relative asset URLs and common Vite/Nuxt/SvelteKit aliases.
        if (language === 'CSS') {
            const relative = web(path.join(parent, specifier));
            if (relative.length) { return relative; }
        }
        if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
            return web('src/' + specifier.slice(2)).concat(web(specifier.slice(2))).slice(0, 1);
        }
        if (specifier.startsWith('$lib/')) { return web('src/lib/' + specifier.slice(5)); }
        if (options?.baseUrl) {
            return web(path.join(baseUrl, specifier));
        }
        return [];
    };
}
