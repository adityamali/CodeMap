import * as ts from 'typescript';
import type { ContextFile } from './ContextIndex';

export function parseScript(file: ContextFile, content: string, scriptKind?: ts.ScriptKind): ContextFile {
    const importSites = file.importSites!;
    const ast = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, scriptKind);
    const addImport = (specifier: ts.StringLiteral, kind?: 'style' | 'asset') => {
        importSites.push({ specifier: specifier.text, line: ast.getLineAndCharacterOfPosition(specifier.getStart(ast)).line + 1,
            ...(kind ? { kind } : {}) });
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
        // Angular component templates and styles are static file dependencies.
        if (ts.isPropertyAssignment(node) && ['templateUrl', 'styleUrl', 'styleUrls'].includes(node.name.getText(ast).replace(/[\"']/g, ''))) {
            const kind = node.name.getText(ast).includes('templateUrl') ? 'asset' : 'style';
            if (ts.isStringLiteral(node.initializer)) { addImport(node.initializer, kind); }
            if (ts.isArrayLiteralExpression(node.initializer)) {
                for (const item of node.initializer.elements) { if (ts.isStringLiteral(item)) { addImport(item, kind); } }
            }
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
