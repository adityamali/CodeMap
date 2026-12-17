import * as vscode from 'vscode';
import * as path from 'path';
import * as ts from 'typescript';
import { projectSources, dependencyMetrics } from './ProjectGraph';
import { isScriptFile } from '../context/Languages';

export interface ModuleInfo {
    id: string;
    name: string;
    type: 'service' | 'utility' | 'component' | 'data' | 'presentation';
    filePath: string;
    dependencies: string[];
    exports: string[];
    imports: string[];
    complexity: number;
    lines: number;
    functions: number;
    classes: number;
}

export interface ClassInfo {
    name: string;
    filePath: string;
    methods: string[];
    properties: string[];
    inheritance: string[];
    implements: string[];
    complexity: number;
}

export interface DataFlowInfo {
    nodes: Array<{
        id: string;
        label: string;
        type: 'input' | 'process' | 'output' | 'store';
    }>;
    edges: Array<{
        from: string;
        to: string;
        label: string;
        data?: string;
    }>;
}

export interface ComplexityInfo {
    file: string;
    complexity: number;
    lines: number;
    functions: number;
    classes: number;
    coverage?: number;
    bugs?: number;
    maintainabilityIndex: number;
}

export class ProjectAnalyzer {
    private sources() {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders?.length || !vscode.workspace.isTrusted) { throw new Error('Open a trusted workspace before indexing'); }
        return projectSources(folders.map(folder => {
            const config = vscode.workspace.getConfiguration('codemap', folder.uri);
            return { root: folder.uri.fsPath, name: folder.name, tests: config.get<boolean>('includeTests', true),
                exclude: config.get<string[]>('excludePatterns', []) };
        }));
    }

    public async analyzeProjectStructure(): Promise<{ modules: ModuleInfo[], relationships: any[], metrics: any }> {
        const modules = await this._scanModules();
        const relationships = this._analyzeRelationships(modules);
        const metrics = this._calculateMetrics(modules);

        return { modules, relationships, metrics };
    }

    public async analyzeClassStructure(): Promise<ClassInfo[]> {
        const classInfos: ClassInfo[] = [];

        const files = await this.sources();

        for (const { index, snapshot, file: source, id: file } of files) {
            if (!isScriptFile(file)) { continue; }
            try {
                const { content } = await index.readContent(source.path, snapshot);
                const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
                const classes = this._extractClasses(sourceFile, file);
                classInfos.push(...classes);
            } catch (error) {
                console.error(`Failed to analyze file ${file}:`, error);
            }
        }

        return classInfos;
    }

    public async analyzeDataFlow(): Promise<DataFlowInfo> {
        const modules = await this._scanModules();
        const nodes = this._identifyDataFlowNodes(modules);
        const edges = this._traceDataFlow(modules, nodes);

        return { nodes, edges };
    }

    public async analyzeComplexity(): Promise<ComplexityInfo[]> {
        const files = await this.sources();
        const complexityData: ComplexityInfo[] = [];

        for (const { index, snapshot, file: source, id: file } of files) {
            if (!isScriptFile(file)) { continue; }
            try {
                const { content } = await index.readContent(source.path, snapshot);
                const analysis = this._calculateFileComplexity(content, file);
                complexityData.push(analysis);
            } catch (error) {
                console.warn(`Failed to analyze complexity for ${file}:`, error);
            }
        }

        return complexityData.sort((a, b) => b.complexity - a.complexity);
    }

    private async _scanModules(): Promise<ModuleInfo[]> {
        return (await this.sources()).map(({ file, id, dependencies }) => {
            const name = path.basename(file.path, path.extname(file.path));
            const exports = file.symbols.filter(symbol => symbol.exported).map(symbol => symbol.name);
            return { id, name, filePath: id, type: this._inferModuleType(name, id, dependencies, exports),
                dependencies, exports, imports: file.imports, complexity: file.complexity, lines: file.lines,
                functions: file.functions, classes: file.classes };
        });
    }

    private _inferModuleType(fileName: string, filePath: string, dependencies: string[], exports: string[]): ModuleInfo['type'] {
        const name = fileName.toLowerCase();
        const path = filePath.toLowerCase();

        if (name.includes('service') || name.includes('api') || name.includes('client')) {
            return 'service';
        } else if (name.includes('util') || name.includes('helper') || name.includes('tool')) {
            return 'utility';
        } else if (name.includes('component') || name.includes('view') || path.includes('component')) {
            return 'presentation';
        } else if (name.includes('model') || name.includes('data') || name.includes('schema')) {
            return 'data';
        } else if (exports.length > dependencies.length && dependencies.length > 0) {
            return 'service';
        } else if (dependencies.length === 0 && exports.length > 0) {
            return 'utility';
        }

        return 'component';
    }

    private _countFunctions(sourceFile: ts.SourceFile): number {
        let count = 0;

        const visit = (node: ts.Node) => {
            if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
                count++;
            }
            ts.forEachChild(node, visit);
        };

        visit(sourceFile);
        return count;
    }

    private _countClasses(sourceFile: ts.SourceFile): number {
        let count = 0;

        const visit = (node: ts.Node) => {
            if (ts.isClassDeclaration(node)) {
                count++;
            }
            ts.forEachChild(node, visit);
        };

        visit(sourceFile);
        return count;
    }

    private _calculateCyclomaticComplexity(rootNode: ts.Node): number {
        let complexity = 1; // Base complexity

        const visit = (node: ts.Node) => {
            // Increment complexity for decision points
            if (ts.isIfStatement(node) ||
                ts.isWhileStatement(node) ||
                ts.isForStatement(node) ||
                ts.isForInStatement(node) ||
                ts.isForOfStatement(node) ||
                ts.isDoStatement(node) ||
                ts.isSwitchStatement(node) ||
                ts.isConditionalExpression(node) ||
                ts.isTryStatement(node)) {
                complexity++;
            } else if (ts.isCaseClause(node)) {
                complexity++;
            }

            ts.forEachChild(node, visit);
        };

        visit(rootNode);
        return Math.max(1, complexity);
    }

    private _extractClasses(sourceFile: ts.SourceFile, filePath: string): ClassInfo[] {
        const classes: ClassInfo[] = [];

        const visit = (node: ts.Node) => {
            if (ts.isClassDeclaration(node) && node.name) {
                const methods: string[] = [];
                const properties: string[] = [];
                const inheritance: string[] = [];
                const implementedInterfaces: string[] = [];

                // Extract heritage clauses (extends, implements)
                if (node.heritageClauses) {
                    for (const clause of node.heritageClauses) {
                        if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
                            clause.types.forEach(type => {
                                if (ts.isIdentifier(type.expression)) {
                                    inheritance.push(type.expression.text);
                                }
                            });
                        } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
                            clause.types.forEach(type => {
                                if (ts.isIdentifier(type.expression)) {
                                    implementedInterfaces.push(type.expression.text);
                                }
                            });
                        }
                    }
                }

                // Extract members
                node.members.forEach(member => {
                    if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
                        methods.push(member.name.text);
                    } else if (ts.isPropertyDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
                        properties.push(member.name.text);
                    }
                });

                const complexity = this._calculateCyclomaticComplexity(node);

                classes.push({
                    name: node.name.text,
                    filePath: filePath,
                    methods,
                    properties,
                    inheritance,
                    implements: implementedInterfaces,
                    complexity
                });
            }

            ts.forEachChild(node, visit);
        };

        visit(sourceFile);
        return classes.length > 0 ? classes : [];
    }

    private _analyzeRelationships(modules: ModuleInfo[]) {
        const relationships = [];
        const ids = new Set(modules.map(item => item.id));

        for (const module of modules) {
            for (const dep of module.dependencies) {
                if (ids.has(dep)) {
                    relationships.push({
                        from: module.id,
                        to: dep,
                        type: 'depends',
                        strength: 1
                    });
                }
            }
        }

        return relationships;
    }

    private _calculateMetrics(modules: ModuleInfo[]) {
        const totalFiles = modules.length;
        const totalLines = modules.reduce((sum, mod) => sum + mod.lines, 0);
        const averageComplexity = totalFiles ? modules.reduce((sum, mod) => sum + mod.complexity, 0) / totalFiles : 0;

        return { totalFiles, totalLines, averageComplexity, ...dependencyMetrics(modules) };
    }

    private _identifyDataFlowNodes(modules: ModuleInfo[]) {
        return modules.map(mod => ({
            id: mod.id,
            label: mod.name,
            type: this._getDataFlowNodeType(mod) as 'input' | 'process' | 'output' | 'store'
        }));
    }

    private _getDataFlowNodeType(module: ModuleInfo): string {
        switch (module.type) {
            case 'data':
                return 'store';
            case 'presentation':
                return 'output';
            case 'service':
                return 'process';
            default:
                return 'process';
        }
    }

    private _traceDataFlow(modules: ModuleInfo[], nodes: any[]) {
        const edges = [];
        const ids = new Set(nodes.map(node => node.id));

        for (const module of modules) {
            for (const dep of module.dependencies) {
                if (ids.has(dep)) {
                    edges.push({
                        from: dep,
                        to: module.id,
                        label: 'data flow',
                        data: 'processed data'
                    });
                }
            }
        }

        return edges;
    }

    private _calculateFileComplexity(content: string, filePath: string): ComplexityInfo {
        const lines = content.split('\n').length;

        try {
            const sourceFile = ts.createSourceFile(
                filePath,
                content,
                ts.ScriptTarget.Latest,
                true
            );

            const functions = this._countFunctions(sourceFile);
            const classes = this._countClasses(sourceFile);
            const complexity = this._calculateCyclomaticComplexity(sourceFile);

            // Calculate maintainability index (simplified)
            const maintainabilityIndex = Math.max(0, Math.min(100, 
                100 - (complexity * 2) - (lines / 100) + (functions * 5)
            ));

            return {
                file: filePath,
                complexity,
                lines,
                functions,
                classes,
                maintainabilityIndex
            };
        } catch (error) {
            // Fallback for non-TypeScript files
            const estimatedComplexity = Math.max(1, Math.floor(lines / 50));

            return {
                file: filePath,
                complexity: estimatedComplexity,
                lines,
                functions: 0,
                classes: 0,
                maintainabilityIndex: Math.max(0, 100 - estimatedComplexity * 10)
            };
        }
    }
}
