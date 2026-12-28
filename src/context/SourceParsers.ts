import * as ts from 'typescript';
import type { ContextFile } from './ContextIndex';
import type { SourceLanguage } from './Languages';
import { hasEmbeddedScript } from './Languages';
import { parseScript } from './ScriptParser';

const blank = (text: string) => text.replace(/[^\r\n]/g, ' ');

// Retain offsets while suppressing comments and literals. This is a conservative
// declaration/import extractor, not a compiler for these languages.
export function maskSource(content: string, language: SourceLanguage): string {
    const chars = content.split('');
    const hashComments = ['Shell', 'PowerShell', 'PHP'].includes(language);
    for (let i = 0; i < content.length;) {
        const rest = content.slice(i, i + 3);
        let end = i;
        const rawRust = language === 'Rust' && /[br]/.test(content[i]) ? /^(?:br|r)(#{0,16})"/.exec(content.slice(i, i + 20)) : null;
        const dollarSQL = language === 'SQL' && content[i] === '$' ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(content.slice(i, i + 100)) : null;
        const here = (language === 'Shell' || language === 'PHP') && rest.startsWith('<<') ? /^(?:<<-?|<<<)[ \t]*["']?([A-Za-z_]\w*)["']?[^\S\n]*\r?\n/.exec(content.slice(i, i + 200)) : null;
        if (rawRust || dollarSQL) {
            const delimiter = rawRust ? '"' + rawRust[1] : dollarSQL![0];
            const opening = (rawRust ?? dollarSQL)![0].length;
            const close = content.indexOf(delimiter, i + opening);
            end = close < 0 ? content.length : close + delimiter.length;
        } else if (language === 'PowerShell' && /^@["']\r?\n/.test(content.slice(i, i + 4))) {
            const close = new RegExp('^' + content[i + 1] + '@[ \\t]*(?:\\r?\\n|$)', 'gm');
            close.lastIndex = i + 2;
            const match = close.exec(content);
            end = match ? match.index + match[0].length : content.length;
        } else if (here) {
            const close = new RegExp('^\\t*' + here[1] + ';?[ \\t]*(?:\\r?\\n|$)', 'gm');
            close.lastIndex = i + here[0].length;
            const match = close.exec(content);
            end = match ? match.index + match[0].length : content.length;
        } else if ((hashComments && content[i] === '#') || (language === 'SQL' && rest.startsWith('--')) ||
            (!['SQL', 'Shell', 'PowerShell'].includes(language) && rest.startsWith('//'))) {
            end = content.indexOf('\n', i);
            if (end < 0) { end = content.length; }
        } else if (rest.startsWith('/*') || (language === 'PowerShell' && rest.startsWith('<#'))) {
            const closing = rest.startsWith('<#') ? '#>' : '*/';
            end = content.indexOf(closing, i + 2);
            end = end < 0 ? content.length : end + 2;
        } else if ((['"', "'"].includes(content[i]) || (content[i] === '`' && language !== 'PowerShell')) &&
            !(language === 'Rust' && /^'[A-Za-z_]\w*[\s>,:&]/.test(content.slice(i, i + 80)))) {
            const quote = content[i];
            const triple = content.slice(i, i + 3) === quote.repeat(3) && ['Kotlin', 'C#'].includes(language);
            const delimiter = triple ? quote.repeat(3) : quote;
            end = i + delimiter.length;
            while (end < content.length) {
                if ((content[end] === '\\' && !['SQL', 'PowerShell'].includes(language)) ||
                    (language === 'PowerShell' && quote === '"' && content[end] === '`')) { end += 2; continue; }
                if (content.startsWith(delimiter, end)) {
                    if (!triple && content[end + 1] === quote && ['SQL', 'C#', 'PowerShell'].includes(language)) { end += 2; continue; }
                    end += delimiter.length; break;
                }
                end++;
            }
        }
        if (end > i) {
            for (; i < Math.min(end, content.length); i++) { if (chars[i] !== '\n' && chars[i] !== '\r') { chars[i] = ' '; } }
        } else { i++; }
    }
    return chars.join('');
}

export function parseSource(file: ContextFile, content: string, language: SourceLanguage): ContextFile {
    const starts = [0];
    for (let i = 0; i < content.length; i++) { if (content[i] === '\n') { starts.push(i + 1); } }
    const line = (offset: number) => {
        let low = 0, high = starts.length;
        while (low + 1 < high) {
            const mid = (low + high) >>> 1;
            if (starts[mid] <= offset) { low = mid; } else { high = mid; }
        }
        return low + 1;
    };
    let masked = maskSource(content, language);
    const braces = new Map<number, number>();
    const stack: number[] = [];
    for (let i = 0; i < masked.length; i++) {
        if (masked[i] === '{') { stack.push(i); }
        if (masked[i] === '}' && stack.length) { braces.set(stack.pop()!, i); }
    }
    const add = (match: RegExpMatchArray, name: string, kind: string, block = true) => {
        const start = match.index! + match[0].search(/\S/);
        const brace = masked.indexOf('{', start);
        const hasBody = block && brace >= start && brace < match.index! + match[0].length;
        const end = hasBody ? braces.get(brace) ?? brace : match.index! + match[0].trimEnd().length - 1;
        if (kind === 'FunctionDeclaration' && ['C#', 'C++', 'PHP', 'Kotlin', 'Razor'].includes(language)) {
            const owner = file.symbols.filter(symbol => symbol.kind === 'ClassDeclaration' && symbol.start <= line(start) && symbol.end >= line(end)).pop();
            if (owner && name !== owner.name) { name = owner.name + '.' + name; kind = 'MethodDeclaration'; }
        }
        if (!name || file.symbols.some(symbol => symbol.name === name && symbol.start === line(start))) { return; }
        file.symbols.push({ name, kind, start: line(start), end: line(end), exported: !/\b(?:private|internal)\b/.test(match[0]),
            signature: content.slice(start, hasBody ? brace : match.index! + match[0].length).replace(/\s+/g, ' ').trim().slice(0, 300) });
        if (kind === 'FunctionDeclaration' || kind === 'MethodDeclaration') { file.functions++; }
        if (kind === 'ClassDeclaration' || kind === 'InterfaceDeclaration') { file.classes++; }
    };
    const imports = (pattern: RegExp, specifier: (match: RegExpMatchArray) => string) => {
        for (const match of content.matchAll(pattern)) {
            const offset = match.index! + match[0].search(/\S/);
            if (!masked[offset]?.trim()) { continue; }
            const value = specifier(match);
            if (value && !file.importSites!.some(site => site.specifier === value && site.line === line(offset))) {
                file.importSites!.push({ specifier: value, line: line(offset) });
            }
        }
    };
    const declarations = (pattern: RegExp, name: number, kind: string, block = true) => {
        for (const match of masked.matchAll(pattern)) { add(match, match[name], kind, block); }
    };

    if (hasEmbeddedScript(file.path) && language !== 'CSS') {
        // Parse just script bodies, keeping their original offsets for evidence.
        let script = blank(content);
        const insert = (start: number, text: string) => { script = script.slice(0, start) + text + script.slice(start + text.length); };
        const markup = content.replace(/<!--[\s\S]*?-->/g, blank);
        for (const match of markup.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
            if (/\btype\s*=\s*["'](?:application\/(?:ld\+)?json|importmap)["']/i.test(match[1])) { continue; }
            insert(match.index! + match[0].indexOf('>') + 1, match[2]);
        }
        if (language === 'Astro') {
            const frontmatter = /^(?:\uFEFF)?---[^\S\n]*\r?\n([\s\S]*?)^---[^\S\n]*(?:\r?\n|$)/m.exec(markup);
            if (frontmatter?.index === 0) { insert(frontmatter[0].indexOf('\n') + 1, frontmatter[1]); }
        }
        parseScript(file, script, ts.ScriptKind.TSX);
        // Restrict markup links to attributes and CSS links to style bodies.
        masked = markup.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi, (_all, open, body, close) => open + blank(body) + close);
        for (const tag of masked.matchAll(/<[A-Za-z][^>]*>/g)) {
            for (const match of tag[0].matchAll(/\b(?:src|href)\s*=\s*["']([^"'{}]+)["']/gi)) {
                const value = match[1];
                const specifier = /^(?:[./@~]|[a-z][\w+.-]*:)/i.test(value) ? value : './' + value;
                file.importSites!.push({ specifier, line: line(tag.index! + match.index!), kind: 'asset' });
            }
        }
        for (const match of masked.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
            const start = match.index! + match[0].indexOf('>') + 1;
            const style = { ...file, symbols: [], imports: [], importSites: [], functions: 0, classes: 0 };
            parseSource(style, blank(content.slice(0, start)) + match[1], 'CSS');
            file.symbols.push(...style.symbols);
            file.importSites!.push(...style.importSites!);
        }
    } else if (language === 'Markdown') {
        // MDX's top-level ESM; prose and fenced examples remain documents.
        const mdx = content.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, blank);
        const script = mdx.split('\n').map(text => /^\s*(?:import|export)\s/.test(text) ? text : blank(text)).join('\n');
        parseScript(file, script, ts.ScriptKind.TSX);
    } else if (language === 'CSS') {
        const relativeStyle = (match: RegExpMatchArray) => /^(?:[./@~$]|[a-z][\w+.-]*:)/i.test(match[1]) ? match[1] : './' + match[1];
        imports(/@(?:import|use|forward)\s+(?:url\(\s*)?["']([^"']+)["']/gi, relativeStyle);
        imports(/\burl\(\s*["']?([^\s"')]+)["']?\s*\)/gi, relativeStyle);
        for (const site of file.importSites!) { site.kind = 'style'; }
        declarations(/^[ \t]*([.#][\w-]+)[^{}]*\{/gm, 1, 'selector');
        declarations(/^[ \t]*(@(?:mixin|function|keyframes)\s+[\w-]+)[^{]*\{/gm, 1, 'style');
    } else if (language === 'SQL') {
        const part = '(?:"(?:[^"\\r\\n]|"")+"|`[^`]+`|\\[[^\\]]+\\]|[\\w]+)';
        const identifier = part + '(?:\\s*\\.\\s*' + part + ')*';
        const normalize = (name: string) => name.replace(/["`\[\]\s]/g, '');
        const create = new RegExp('\\bCREATE\\s+(?:OR\\s+(?:REPLACE|ALTER)\\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|UNIQUE)\\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE|TRIGGER|INDEX)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(' + identifier + ')', 'gi');
        for (const match of content.matchAll(create)) {
            if (masked[match.index!]?.trim()) { add(match, normalize(match[1]), 'sql', false); }
        }
        imports(new RegExp('\\b(?:FROM|JOIN|REFERENCES|INTO|UPDATE|CALL)\\s+(' + identifier + ')', 'gi'), match => normalize(match[1]));
        imports(/^[ \t]*(?:\\i[r]?|:r)\s+["']?([^\s"';]+)/gmi, match => match[1]);
    } else if (language === 'Shell' || language === 'PowerShell') {
        declarations(/^[ \t]*(?:function\s+)?([\w-]+)\s*\(\s*\)\s*\{/gm, 1, 'FunctionDeclaration');
        declarations(/^[ \t]*function\s+([\w:-]+)\s*(?:\([^\n]*\))?\s*\{/gmi, 1, 'FunctionDeclaration');
        imports(/^[ \t]*(?:source|\.|Import-Module|using\s+module)\s+["']?([^\s"';]+)/gmi, match => match[1]);
    } else if (language === 'Rust') {
        declarations(/\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)[^{;]*\{/g, 1, 'FunctionDeclaration');
        declarations(/\b(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+(\w+)[^{;]*(?:\{|;)/g, 1, 'ClassDeclaration');
        imports(/\bmod\s+(\w+)\s*;/g, match => './' + match[1]);
        imports(/\buse\s+([\w:*]+)(?:\{([^}]+)\})?\s*;/g, match => match[1].replace(/::$/, '') + (match[2] ? '::*' : ''));
    } else if (language === 'Kotlin') {
        file.namespace = /^\s*package\s+([\w.]+)/m.exec(masked)?.[1];
        imports(/^\s*import\s+([\w.*]+)/gm, match => match[1]);
        declarations(/\b(?:data\s+|sealed\s+|enum\s+|annotation\s+)?(?:class|interface|object)\s+(\w+)[^{\n]*(?:\{|$)/gm, 1, 'ClassDeclaration');
        declarations(/\b(?:suspend\s+)?fun\s+(?:<[^>]+>\s*)?(?:[\w<>?.]+\.)?(\w+)\s*\([^)]*\)[^{=\n]*(?:\{|=[^\n]*)/g, 1, 'FunctionDeclaration');
    } else if (language === 'PHP') {
        file.namespace = /\bnamespace\s+([\w\\]+)/.exec(masked)?.[1];
        declarations(/\b(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+(\w+)[^{;]*\{/g, 1, 'ClassDeclaration');
        declarations(/\bfunction\s+&?\s*(\w+)\s*\([^)]*\)[^{;]*\{/g, 1, 'FunctionDeclaration');
        imports(/\b(?:require|include)(?:_once)?\s*\(?\s*["']([^"']+)["']/g, match => match[1]);
        imports(/\b(?:require|include)(?:_once)?\s*\(?\s*__DIR__\s*\.\s*["']([^"']+)["']/g, match => '.' + match[1]);
        imports(/\buse\s+(?:function\s+|const\s+)?([\w\\]+)/g, match => match[1]);
        imports(/@(?:extends|include|includeIf|includeOnce|component)\s*\(\s*["']([^"']+)["']/g, match => 'view:' + match[1]);
    } else if (['C', 'C++', 'C#', 'Razor'].includes(language)) {
        if (language === 'C' || language === 'C++') {
            imports(/^[ \t]*#\s*include\s*[<"]([^>"]+)[>"]/gm, match => match[1]);
        } else {
            file.namespace = /\bnamespace\s+([\w.]+)/.exec(masked)?.[1];
            imports(/^[ \t]*@?(?:global\s+)?using\s+(?:static\s+)?(?:\w+\s*=\s*)?([\w.]+)\s*;?/gm, match => match[1]);
            imports(/<partial\s+name\s*=\s*["']([^"']+)["']/gi, match => 'view:' + match[1]);
        }
        declarations(/\b(?:class|struct|interface|enum|record)\s+(?:class\s+|struct\s+)?(\w+)(?=\s|[:(<{])[^{;]*\{/g, 1, 'ClassDeclaration');
        // A return type distinguishes common signatures and prototypes from calls.
        for (const match of masked.matchAll(/^[ \t]*(?:(?:public|private|protected|internal|static|virtual|override|async|inline|extern|constexpr|unsafe|sealed|partial|abstract|final)\s+)*(?:[\w:<>?,[\]*&]+\s+)+([~\w:]+)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:->[^\n{;]+)?\s*(?:\{|;)/gm)) {
            if (!/^(?:return|throw|new|else|if|while|for|switch|catch)\b/.test(match[0].trim())) { add(match, match[1], 'FunctionDeclaration'); }
        }
    }
    file.complexity += (masked.match(/\b(?:if|for|while|case|catch|when)\b|&&|\|\|/g) ?? []).length;
    file.imports = [...new Set(file.importSites!.map(site => site.specifier))].sort();
    return file;
}
