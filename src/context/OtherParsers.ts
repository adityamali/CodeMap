import { parser as python } from '@lezer/python';
import { parser as go } from '@lezer/go';
import { parser as java } from '@lezer/java';
import type { SyntaxNode } from '@lezer/common';
import type { ContextFile } from './ContextIndex';

export type OtherLanguage = 'Python' | 'Go' | 'Java';
const parsers = { Python: python, Go: go, Java: java };
const decisionNodes = new Set(['IfStatement', 'ElifClause', 'ForStatement', 'ForRange', 'WhileStatement', 'CatchClause', 'ExceptClause', 'CaseClause', 'CaseLabel']);
const javaTypes = new Set(['ClassDeclaration', 'InterfaceDeclaration', 'RecordDeclaration', 'EnumDeclaration', 'AnnotationTypeDeclaration']);
const javaFunctions = new Set(['ConstructorDeclaration', 'MethodDeclaration', 'CompactConstructorDeclaration']);
const relevantNodes = {
    Python: new Set(['ImportStatement', 'ClassDefinition', 'FunctionDefinition']),
    Go: new Set(['ImportSpec', 'TypeSpec', 'AliasSpec', 'FunctionDecl', 'MethodDecl']),
    Java: new Set(['PackageDeclaration', 'ImportDeclaration', ...javaTypes, ...javaFunctions])
};

function lineNumbers(text: string) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) { if (text[i] === '\n') { starts.push(i + 1); } }
    return (offset: number) => {
        let low = 0, high = starts.length;
        while (low + 1 < high) {
            const middle = (low + high) >>> 1;
            if (starts[middle] <= offset) { low = middle; } else { high = middle; }
        }
        return low + 1;
    };
}

export function parseOtherSource(file: ContextFile, content: string, language: OtherLanguage): ContextFile {
    const line = lineNumbers(content);
    const text = (node?: SyntaxNode | null) => node ? content.slice(node.from, node.to) : '';
    const add = (node: SyntaxNode, name: string, kind: string, exported: boolean, body?: SyntaxNode | null) => {
        if (!name) { return; }
        file.symbols.push({ name, kind, exported, start: line(node.from), end: line(Math.max(node.from, node.to - 1)),
            signature: content.slice(node.from, body?.from ?? node.to).replace(/\s+/g, ' ').trim().slice(0, 300) });
    };
    const addImport = (specifier: string, start: number) => {
        file.importSites!.push({ specifier, line: line(start) });
    };

    const parsePython = (node: SyntaxNode) => {
        if (node.name === 'ImportStatement') {
            const statement = text(node).replace(/#[^\n]*/g, '').replace(/\\\r?\n/g, ' ');
            const from = /^from\s+([\w.]+)\s+import\s+([\s\S]+)/.exec(statement);
            if (from && /\w/.test(from[1])) { addImport(from[1], node.from); return; }
            const list = from?.[2] ?? statement.replace(/^import\s+/, '');
            for (const match of list.matchAll(/(?:^|,)\s*\(?\s*([\w.]+)/g)) { addImport(`${from?.[1] ?? ''}${match[1]}`, node.from); }
            return;
        }
        const name = text(node.getChild('VariableName'));
        if (node.name === 'ClassDefinition') {
            file.classes++;
            add(node, name, 'ClassDeclaration', !name.startsWith('_'), node.getChild('Body'));
        } else if (node.name === 'FunctionDefinition') {
            file.functions++;
            const owner = (node.parent?.name === 'DecoratedStatement' ? node.parent.parent : node.parent)?.parent;
            const className = owner?.name === 'ClassDefinition' ? text(owner.getChild('VariableName')) : '';
            add(node, className ? `${className}.${name}` : name, className ? 'MethodDeclaration' : 'FunctionDeclaration',
                !name.startsWith('_'), node.getChild('Body'));
        }
    };

    const parseGo = (node: SyntaxNode) => {
        if (node.name === 'ImportSpec') {
            const item = node.getChild('String');
            const specifier = text(item).slice(1, -1);
            if (item && /^[\w./-]+$/.test(specifier)) { addImport(specifier, item.from); }
        } else if (node.name === 'TypeSpec' || node.name === 'AliasSpec') {
            const name = text(node.getChild('DefName'));
            const struct = node.getChild('StructType');
            const contract = node.getChild('InterfaceType');
            if (struct) { file.classes++; }
            add(node, name, struct ? 'ClassDeclaration' : contract ? 'InterfaceDeclaration' : 'type', /^\p{Lu}/u.test(name),
                struct?.getChild('StructBody') ?? contract?.getChild('InterfaceBody'));
        } else if (node.name === 'FunctionDecl' || node.name === 'MethodDecl') {
            file.functions++;
            const method = node.name === 'MethodDecl';
            const name = text(node.getChild(method ? 'FieldName' : 'DefName'));
            const receiver = method ? text(node.getChild('Parameters')?.getChild('Parameter')?.lastChild).match(/\*?\s*([\p{L}_][\p{L}\d_]*)/u)?.[1] : undefined;
            add(node, receiver ? `${receiver}.${name}` : name, method ? 'MethodDeclaration' : 'FunctionDeclaration', /^\p{Lu}/u.test(name), node.getChild('Block'));
        }
    };

    const parseJava = (node: SyntaxNode) => {
        if (node.name === 'PackageDeclaration') {
            file.namespace = text(node.getChild('ScopedIdentifier') ?? node.getChild('Identifier')).replace(/\s/g, '');
        } else if (node.name === 'ImportDeclaration') {
            const name = text(node.getChild('ScopedIdentifier') ?? node.getChild('Identifier')).replace(/\s/g, '');
            if (name) { addImport(`${name}${node.getChild('Asterisk') ? '.*' : ''}`, node.from); }
        } else if (javaTypes.has(node.name) || javaFunctions.has(node.name)) {
            const name = text(node.getChild('Definition'));
            const owners: string[] = [];
            for (let parent = node.parent; parent; parent = parent.parent) {
                if (javaTypes.has(parent.name)) { owners.unshift(text(parent.getChild('Definition'))); }
            }
            const named = [...owners, name].filter(Boolean).join('.');
            const method = javaFunctions.has(node.name);
            if (method) { file.functions++; } else { file.classes++; }
            const body = node.lastChild;
            add(node, name ? named : '', method ? 'MethodDeclaration' : node.name, /\bpublic\b/.test(text(node.getChild('Modifiers'))),
                body && /Body$|^Block$/.test(body.name) ? body : undefined);
        }
    };

    const inspect = { Python: parsePython, Go: parseGo, Java: parseJava }[language];
    parsers[language].parse(content).iterate({ enter(ref) {
        if (decisionNodes.has(ref.name)) { file.complexity++; }
        if (relevantNodes[language].has(ref.name)) { inspect(ref.node); }
    } });
    file.imports = [...new Set(file.importSites!.map(site => site.specifier))].sort();
    return file;
}
