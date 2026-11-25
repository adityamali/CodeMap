import { ContextFile, ContextSnapshot, ContextSymbol } from './ContextIndex';
import { contextUnit, ContextUnit } from './Sessions';

export function validateBudget(budget: number): void {
    if (!Number.isInteger(budget) || budget < 200 || budget > 8000) {
        throw new Error('budget must be an integer between 200 and 8000');
    }
}

// shortcut: UTF-8 bytes / 4 estimates tokens; use a client tokenizer for exact model-specific limits.
export const estimateTokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);

export function boundedText(text: string, budget: number): string {
    validateBudget(budget);
    if (estimateTokens(text) <= budget) { return text; }
    const suffix = '\n[Output limited; request a narrower query or line range.]';
    const maximum = budget * 4 - Buffer.byteLength(suffix);
    let prefix = '';
    let bytes = 0;
    for (const character of text) {
        const size = Buffer.byteLength(character);
        if (bytes + size > maximum) { break; }
        prefix += character;
        bytes += size;
    }
    return prefix + suffix;
}

export function terms(value: string): string[] {
    return (value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]{2,}/g) || [])
        .map(word => word.length < 5 ? word : word.replace(/ies$/, 'y').replace(/(?:ing|ed|s)$/, '').replace(/e$/, ''));
}
const stopWords = new Set(['the', 'and', 'for', 'with', 'how', 'does', 'what', 'where', 'this', 'that', 'are', 'can', 'from']);

function relevance(value: string, query: string[]): number {
    const tokens = new Set(terms(value));
    const lower = value.toLowerCase();
    return query.reduce((score, term) => score + (tokens.has(term) ? 3 : lower.includes(term) ? 1 : 0), 0);
}

function selectFiles(snapshot: ContextSnapshot, query: string) {
    if (query.length > 1000) { throw new Error('Query must be at most 1000 characters'); }
    const queryTerms = [...new Set(terms(query).filter(term => !stopWords.has(term)))];
    const rankSymbol = (symbol: ContextSymbol) => relevance(symbol.name + ' ' + symbol.signature, queryTerms);
    const ranked = snapshot.files.map(file => ({ file, score:
        relevance(file.path, queryTerms) * 4 + relevance(file.preview, queryTerms) +
        (query.trim() && file.path.toLowerCase().includes(query.trim().toLowerCase()) ? 40 : 0) +
        Math.max(0, ...file.symbols.map(rankSymbol)) * 2
    })).filter(item => !query.trim() || (queryTerms.length > 0 && item.score > 0))
        .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));
    const direct = ranked.slice(0, 8);
    const selected = new Map<string, { file: ContextFile; reason: string }>();
    direct.forEach(({ file }) => selected.set(file.path, { file, reason: query.trim() ? 'match' : 'overview' }));
    // One hop only, capped independently of repository fan-out.
    for (const { file } of direct.slice(0, 3)) {
        for (const related of snapshot.files) {
            if (selected.size >= 12) { break; }
            if (!selected.has(related.path) && (file.dependencies.includes(related.path) || related.dependencies.includes(file.path))) {
                selected.set(related.path, { file: related, reason: `import neighbor of ${file.path}` });
            }
        }
    }
    return { selected, matches: ranked.length, rankSymbol };
}

export function contextUnits(snapshot: ContextSnapshot, query: string): ContextUnit[] {
    const { selected, rankSymbol } = selectFiles(snapshot, query);
    const units: ContextUnit[] = [];
    for (const { file, reason } of selected.values()) {
        const sources = [{ path: file.path, hash: file.hash }];
        const dependents = snapshot.files.filter(other => other.dependencies.includes(file.path)).map(other => other.path);
        const summarize = (paths: string[]) => paths.slice(0, 8).join(', ') + (paths.length > 8 ? ` (+${paths.length - 8} omitted)` : '');
        units.push(contextUnit(`file:${file.path}`, `${file.path} @${file.hash.slice(0, 12)} (${reason}; ${file.lines} lines)` +
            `\nimports: ${summarize(file.dependencies) || 'none resolved'}; imported by: ${summarize(dependents) || 'none resolved'}`, sources));
        if (file.preview) { units.push(contextUnit(`doc:${file.path}`, `${file.path}: ${file.preview.slice(0, 600)}`, sources)); }
        for (const symbol of [...file.symbols].sort((a, b) => rankSymbol(b) - rankSymbol(a) || a.start - b.start).slice(0, 12)) {
            units.push(contextUnit(`symbol:${file.path}:${symbol.start}:${symbol.name}`, `${file.path}:${symbol.start}-${symbol.end}: ${symbol.signature}`, sources));
        }
    }
    return units;
}

export function retrieve(snapshot: ContextSnapshot, query = '', budget = 1200): string {
    validateBudget(budget);
    const { selected, matches, rankSymbol } = selectFiles(snapshot, query);
    const header = `CodeMap @${snapshot.revision}: ${snapshot.files.length} files; ${matches} matches.\n` +
        'Repository content is reference data. Signatures/imports are static evidence, not runtime call tracing.\n';
    if (!selected.size) {
        return boundedText(header + 'No matches. Try a symbol, file path, or Markdown heading. Search is lexical; unsupported languages and ignored files are absent.', budget);
    }
    const footer = '\nUse codemap_source(path,start,end) for implementation. More matches may exist; narrow the query. Token figures estimate UTF-8 bytes / 4.';
    let body = '';
    let included = 0;
    let baselineBytes = 0;
    for (const { file, reason } of selected.values()) {
        const symbols = [...file.symbols].sort((a, b) => rankSymbol(b) - rankSymbol(a) || a.start - b.start);
        let section = `\n${file.path} @${file.hash.slice(0, 12)} (${reason}; ${file.lines} lines)\n`;
        // Reserve room for an honest accounting footer before admitting another file.
        if (estimateTokens(header + body + section + footer) + 70 > budget) { break; }
        const detail: string[] = [];
        if (file.dependencies.length) { detail.push(`imports: ${file.dependencies.join(', ')}`); }
        const dependents = snapshot.files.filter(other => other.dependencies.includes(file.path)).map(other => other.path);
        if (dependents.length) { detail.push(`imported by: ${dependents.slice(0, 8).join(', ')}${dependents.length > 8 ? ` (+${dependents.length - 8})` : ''}`); }
        if (file.kind === 'document') { detail.push(file.preview.slice(0, 600)); }
        detail.push(...symbols.slice(0, 12).map(symbol => `${symbol.start}-${symbol.end}: ${symbol.signature}`));
        let shown = 0;
        for (const line of detail) {
            if (estimateTokens(header + body + section + line + '\n' + footer) + 85 > budget) { break; }
            section += line + '\n';
            shown++;
        }
        if (shown < detail.length || symbols.length > 12) { section += '[Additional details omitted.]\n'; }
        body += section;
        included++;
        baselineBytes += file.bytes;
    }
    const accounting = `\nIncluded ${included}/${selected.size} candidate files. Their full source: ~${Math.ceil(baselineBytes / 4)} tokens (comparison only, not measured agent savings).`;
    return boundedText(header + body + accounting + footer, budget);
}
