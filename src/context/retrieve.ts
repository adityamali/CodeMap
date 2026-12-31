import { ContextFile, ContextSnapshot, ContextSymbol } from './ContextIndex';
import { contextUnit, ContextUnit } from './Sessions';
import { snapshotFiles } from './SnapshotFiles';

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
        .map(word => word.length < 5 ? word : word.replace(/ies$/, 'y')
            .replace(/(?<=[a-z]{6})(?:ements?|ments?)$/, '').replace(/(?:ing|ed|s)$/, '').replace(/e$/, ''));
}
export const exactIdentifiers = (query: string) => query.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [];

const stopWords = new Set(['the', 'and', 'for', 'with', 'how', 'does', 'what', 'where', 'this', 'that', 'are', 'can', 'from']);
export const queryTerms = (query: string) => [...new Set(terms(query).filter(term => !stopWords.has(term)))];

type Vocabulary = {
    postings: Map<string, number[]>;
    fragments: Map<string, string[]>;
};
const vocabularies = new WeakMap<ContextFile[], Vocabulary>();
const fileWords = new WeakMap<ContextSymbol[], Set<string>>();

function vocabulary(files: ContextFile[]): Vocabulary {
    let index = vocabularies.get(files);
    if (index) { return index; }
    const postings = new Map<string, number[]>();
    const fragments = new Map<string, string[]>();
    files.forEach((file, position) => {
        let words = fileWords.get(file.symbols);
        if (!words) {
            const text = [file.path, file.preview, ...file.symbols.map(symbol => `${symbol.name} ${symbol.signature}`)].join(' ');
            // Keep both stemmed terms and raw words to find inflections and partial identifiers.
            words = new Set([...terms(text), ...(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])]);
            fileWords.set(file.symbols, words);
        }
        for (const word of words) {
            const positions = postings.get(word);
            if (positions) { positions.push(position); continue; }
            postings.set(word, [position]);
            const grams = new Set<string>();
            for (let offset = 0; offset <= word.length - 3; offset++) { grams.add(word.slice(offset, offset + 3)); }
            for (const gram of grams) {
                const words = fragments.get(gram) ?? [];
                words.push(word);
                fragments.set(gram, words);
            }
        }
    });
    index = { postings, fragments };
    vocabularies.set(files, index);
    return index;
}

function matchingFiles(files: ContextFile[], query: string[]): Set<number> {
    const { postings, fragments } = vocabulary(files);
    const candidates = new Set<number>();
    for (const term of query) {
        let smallest: string[] | undefined;
        for (let offset = 0; offset <= term.length - 3; offset++) {
            const words = fragments.get(term.slice(offset, offset + 3)) ?? [];
            if (!smallest || words.length < smallest.length) { smallest = words; }
        }
        for (const word of smallest ?? postings.keys()) {
            if (word.includes(term)) { for (const position of postings.get(word)!) { candidates.add(position); } }
        }
    }
    return candidates;
}

function relevance(value: string, query: string[]): number {
    if (!query.length) { return 0; }
    const tokens = new Set(terms(value));
    const lower = value.toLowerCase();
    return query.reduce((score, term) => score + (tokens.has(term) ? 3 : lower.includes(term) ? 1 : 0), 0);
}

export function selectFiles(snapshot: ContextSnapshot, query: string, sourceOnly = false) {
    if (query.length > 1000) { throw new Error('Query must be at most 1000 characters'); }
    const needle = query.trim().toLowerCase();
    const searchTerms = queryTerms(query);
    const identifiers = exactIdentifiers(query);
    const rankSymbol = (symbol: ContextSymbol) => relevance(symbol.name, searchTerms) * 3 + relevance(symbol.signature, searchTerms);
    const rankedSymbols = (file: ContextFile) => file.symbols.map(symbol => ({ symbol, score: rankSymbol(symbol) }))
        .sort((a, b) => b.score - a.score || a.symbol.start - b.symbol.start)
        .slice(0, 12).map(item => item.symbol);
    const direct: Array<{ file: ContextFile; score: number }> = [];
    const compare = (a: typeof direct[number], b: typeof direct[number]) => b.score - a.score || a.file.path.localeCompare(b.file.path);
    let matches = 0;
    const admit = (file: ContextFile, score: number) => {
        if (sourceOnly && file.kind !== 'source') { return; }
        matches++;
        const item = { file, score };
        const position = direct.findIndex(previous => compare(item, previous) < 0);
        if (position >= 0) { direct.splice(position, 0, item); }
        else if (direct.length < 12) { direct.push(item); }
        if (direct.length > 12) { direct.pop(); }
    };
    const { byPath, dependents, order } = snapshotFiles(snapshot);
    if (!needle) {
        for (const file of snapshot.files) { admit(file, 0); }
    } else if (searchTerms.length || /[./\\]/.test(needle)) {
        const exact = byPath.get(query.trim());
        const candidates = searchTerms.length ? matchingFiles(snapshot.files, searchTerms) : new Set<number>();
        if (exact) { candidates.add(order.get(exact.path)!); }
        for (const position of candidates) {
            const file = snapshot.files[position];
            const filePath = file.path.toLowerCase();
            let score = relevance(file.path, searchTerms) * 2 + relevance(file.preview, searchTerms);
            score += filePath === needle ? 80 : filePath.includes(needle) ? 40 : 0;
            score += file.symbols.reduce((best, symbol) => Math.max(best, rankSymbol(symbol)), 0) * 2;
            score += identifiers.filter(identifier => file.symbols.some(symbol =>
                new RegExp('\\b' + identifier + '\\b').test(symbol.signature))).length * 40;
            if (score > 0) { admit(file, score); }
        }
    }
    const selected = new Map<string, { file: ContextFile; reason: string }>();
    direct.forEach(({ file }) => selected.set(file.path, { file, reason: needle ? 'match' : 'overview' }));
    // One hop only, capped independently of repository fan-out.
    for (const { file } of direct.slice(0, 3)) {
        if (selected.size >= 16) { break; }
        const neighbors = [...new Set([...file.dependencies, ...(dependents.get(file.path) ?? [])])]
            .sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
        for (const neighbor of neighbors) {
            if (selected.size >= 16) { break; }
            const related = byPath.get(neighbor);
            if (related && !selected.has(neighbor)) {
                selected.set(neighbor, { file: related, reason: `import neighbor of ${file.path}` });
            }
        }
    }
    return { selected, matches, rankedSymbols, dependents };
}

export function contextUnits({ selected, rankedSymbols, dependents }: ReturnType<typeof selectFiles>, fileOnly = false): ContextUnit[] {
    const units: ContextUnit[] = [];
    for (const { file, reason } of selected.values()) {
        const sources = [{ path: file.path, hash: file.hash }];
        const summarize = (paths: string[]) => paths.slice(0, 8).join(', ') + (paths.length > 8 ? ` (+${paths.length - 8} omitted)` : '');
        units.push(contextUnit(`file:${file.path}`, `${file.path} @${file.hash.slice(0, 12)} (${reason}; ${file.lines} lines)` +
            `\nimports: ${summarize(file.dependencies) || 'none resolved'}; imported by: ${summarize(dependents.get(file.path) ?? []) || 'none resolved'}`, sources));
        if (fileOnly) { continue; }
        if (file.preview) { units.push(contextUnit(`doc:${file.path}`, `${file.path}: ${file.preview.slice(0, 600)}`, sources)); }
        for (const symbol of rankedSymbols(file)) {
            units.push(contextUnit(`symbol:${file.path}:${symbol.start}:${symbol.name}`, `${file.path}:${symbol.start}-${symbol.end}: ${symbol.signature}`, sources));
        }
    }
    return units;
}

export function retrieve(snapshot: ContextSnapshot, query = '', budget = 1200): string {
    validateBudget(budget);
    const { selected, matches, rankedSymbols, dependents } = selectFiles(snapshot, query);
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
        let section = `\n${file.path} @${file.hash.slice(0, 12)} (${reason}; ${file.lines} lines)\n`;
        // Reserve room for an honest accounting footer before admitting another file.
        if (estimateTokens(header + body + section + footer) + 70 > budget) { break; }
        const detail: string[] = [];
        if (file.dependencies.length) { detail.push(`imports: ${file.dependencies.join(', ')}`); }
        const incoming = dependents.get(file.path) ?? [];
        if (incoming.length) { detail.push(`imported by: ${incoming.slice(0, 8).join(', ')}${incoming.length > 8 ? ` (+${incoming.length - 8})` : ''}`); }
        if (file.kind === 'document') { detail.push(file.preview.slice(0, 600)); }
        detail.push(...rankedSymbols(file).map(symbol => `${symbol.start}-${symbol.end}: ${symbol.signature}`));
        let shown = 0;
        for (const line of detail) {
            if (estimateTokens(header + body + section + line + '\n' + footer) + 85 > budget) { break; }
            section += line + '\n';
            shown++;
        }
        if (shown < detail.length || file.symbols.length > 12) { section += '[Additional details omitted.]\n'; }
        body += section;
        included++;
        baselineBytes += file.bytes;
    }
    const accounting = `\nIncluded ${included}/${selected.size} candidate files. Their full source: ~${Math.ceil(baselineBytes / 4)} tokens (comparison only, not measured agent savings).`;
    return boundedText(header + body + accounting + footer, budget);
}
