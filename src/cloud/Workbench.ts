import { promises as fs } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import * as path from 'node:path';
import { z } from 'zod';
import { formatSource, importTargets, type ContextFile, type ContextIndex, type ContextSnapshot } from '../context/ContextIndex';
import { languageOf, languages } from '../context/Languages';
import { snapshotFiles } from '../context/SnapshotFiles';
import { findImportPath, maxImportHops } from '../context/ImportPath';

const assets = new Map([
    ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
    ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
    ['/codemap.svg', { file: 'codemap.svg', mime: 'image/svg+xml' }],
    ['/codemap-mark.svg', { file: 'codemap-mark.svg', mime: 'image/svg+xml' }],
    ['/code-layers.svg', { file: 'code-layers.svg', mime: 'image/svg+xml' }],
    ['/codemap-preview.png', { file: 'codemap-preview.png', mime: 'image/png' }],
    ['/landing.js', { file: 'landing.js', mime: 'text/javascript; charset=utf-8' }],
    ['/landing.css', { file: 'landing.css', mime: 'text/css; charset=utf-8' }],
    ['/pages.css', { file: 'pages.css', mime: 'text/css; charset=utf-8' }],
    ['/mobile.css', { file: 'mobile.css', mime: 'text/css; charset=utf-8' }],
    ['/workbench.css', { file: 'workbench.css', mime: 'text/css; charset=utf-8' }],
    ['/effects.js', { file: 'effects.js', mime: 'text/javascript; charset=utf-8' }],
    ['/workbench.js', { file: 'workbench.js', mime: 'text/javascript; charset=utf-8' }]
]);

interface PublicAsset { stamp: string; contents: Buffer; compressed: Buffer; etag: string }
const publicAssets = new Map<string, Promise<PublicAsset>>();

export async function serveWorkbenchAsset(url: string, directory: string, response: ServerResponse, request?: IncomingMessage, authenticated = false): Promise<boolean> {
    const asset = assets.get(url);
    if (!asset) { return false; }
    const file = path.join(directory, asset.file);
    const stat = await fs.stat(file, { bigint: true });
    const stamp = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    let pending = publicAssets.get(file);
    if (!pending || (await pending).stamp !== stamp) {
        pending = fs.readFile(file).then(contents => ({ stamp, contents, compressed: gzipSync(contents),
            etag: '"' + createHash('sha256').update(contents).digest('hex') + '"' }));
        publicAssets.set(file, pending);
        pending.catch(() => { if (publicAssets.get(file) === pending) { publicAssets.delete(file); } });
    }
    const value = await pending;
    response.setHeader('Cache-Control', authenticated ? 'private, no-store' : 'public, max-age=0, must-revalidate');
    response.setHeader('Vary', authenticated ? 'Cookie, Accept-Encoding' : 'Accept-Encoding');
    response.setHeader('ETag', value.etag);
    response.setHeader('Content-Type', asset.mime);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    const acceptsGzip = request?.headers['accept-encoding']?.split(',').some(encoding => {
        const [name, ...parameters] = encoding.trim().split(';');
        const quality = parameters.find(parameter => parameter.trim().startsWith('q='));
        return name === 'gzip' && (!quality || Number(quality.trim().slice(2)) > 0);
    });
    const body = acceptsGzip && value.compressed.length < value.contents.length ? value.compressed : value.contents;
    const etag = body === value.compressed ? value.etag.slice(0, -1) + '-gzip"' : value.etag;
    response.setHeader('ETag', etag);
    const candidates = request?.headers['if-none-match']?.split(',').map(tag => tag.trim().replace(/^W\//, '')) ?? [];
    if (candidates.includes(etag) || candidates.includes('*')) {
        response.writeHead(304); response.end(); return true;
    }
    if (body === value.compressed) { response.setHeader('Content-Encoding', 'gzip'); }
    response.setHeader('Content-Length', body.length);
    response.writeHead(200); response.end(body);
    return true;
}

const pageSize = 100;
const directoryPath = z.string().max(1000).refine(value => value === '' ||
    value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..'));
const filters = z.object({ query: z.string().max(200), language: z.enum(languages).or(z.literal('')),
    offset: z.coerce.number().int().min(0).max(100_000), folder: directoryPath.optional() });
const sourceRequest = z.object({ path: z.string().min(1).max(1000), line: z.coerce.number().int().positive() });
const traceRequest = z.object({ from: sourceRequest.shape.path, to: sourceRequest.shape.path });
const summarize = (file: ContextFile) => ({ path: file.path, language: languageOf(file.path), symbols: file.symbols.length });
const pathOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

type Network = { paths: string[]; imports: number[][]; languages: Array<ReturnType<typeof languageOf>> };
const networks = new WeakMap<ContextFile[], Network>();

// Keep topology independent of source paging and the per-file inspector link limit.
export function workspaceNetwork(snapshot: ContextSnapshot) {
    let network = networks.get(snapshot.files);
    if (!network) {
        const paths = snapshot.files.map(file => file.path);
        const ids = new Map(paths.map((name, index) => [name, index]));
        const imports = snapshot.files.map(file => file.dependencies.map(target => ids.get(target))
            .filter((id): id is number => id !== undefined));
        network = { paths, imports, languages: paths.map(languageOf) };
        networks.set(snapshot.files, network);
    }
    return { revision: snapshot.revision, ...network };
}

export function workspaceMap(snapshot: ContextSnapshot, query: URLSearchParams) {
    const result = filters.safeParse({ query: query.get('q') ?? '', language: query.get('language') ?? '',
        offset: query.get('offset') ?? 0, folder: query.get('folder') ?? undefined });
    if (!result.success) { return; }
    const { language, offset, folder } = result.data;
    const browsing = folder !== undefined;
    const prefix = folder ? `${folder}/` : '';
    const needle = result.data.query.trim().toLowerCase();
    const counts = new Map<string, number>();
    const directories = new Map<string, number>();
    const files: ReturnType<typeof summarize>[] = [];
    const { dependents } = snapshotFiles(snapshot);
    let edges = 0, matches = 0, entry: string | undefined, mostConnections = -1;
    for (const file of snapshot.files) {
        const summary = summarize(file);
        if (summary.language) { counts.set(summary.language, (counts.get(summary.language) ?? 0) + 1); }
        edges += file.dependencies.length;
        if (language && summary.language !== language) { continue; }
        if (!file.path.startsWith(prefix)) { continue; }
        if (needle && !file.path.toLowerCase().includes(needle) && !file.symbols.some(symbol => symbol.name.toLowerCase().includes(needle))) { continue; }
        if (browsing) {
            const separator = file.path.indexOf('/', prefix.length);
            if (separator >= 0) {
                const directory = file.path.slice(0, separator);
                directories.set(directory, (directories.get(directory) ?? 0) + 1);
            } else { files.push(summary); }
        } else if (matches >= offset && files.length < pageSize) { files.push(summary); }
        matches++;
        const connections = file.dependencies.length + (dependents.get(file.path)?.length ?? 0);
        if (connections > mostConnections) { entry = file.path; mostConnections = connections; }
    }
    const metadata = { unsupportedSources: !folder && !offset && !language && !needle ? snapshot.unsupportedSources : undefined,
        coverage: snapshot.coverage, skipped: snapshot.skipped, revision: snapshot.revision, counts: Object.fromEntries(counts), total: snapshot.files.length, edges, matches, entry };
    if (!browsing) { return { ...metadata, files, next: offset + files.length < matches ? offset + files.length : undefined }; }
    const directoryPage = [...directories].sort(([a], [b]) => pathOrder.compare(a, b)).slice(offset, offset + pageSize);
    const fileOffset = Math.max(0, offset - directories.size);
    const filePage = files.sort((a, b) => pathOrder.compare(a.path, b.path)).slice(fileOffset, fileOffset + pageSize - directoryPage.length);
    return { ...metadata, files: filePage, directories: directoryPage.map(([path, count]) => ({ path, count })),
        next: offset + pageSize < directories.size + files.length ? offset + pageSize : undefined };
}

export async function workspaceFile(index: ContextIndex, snapshot: ContextSnapshot, query: URLSearchParams) {
    const result = sourceRequest.safeParse({ path: query.get('path'), line: query.get('line') ?? 1 });
    if (!result.success) { return { status: 400, body: { error: 'Supply an indexed file path and a positive line number' } }; }
    const { byPath, dependents } = snapshotFiles(snapshot);
    const file = byPath.get(result.data.path);
    if (!file) { return { status: 404, body: { error: 'This file is no longer in the index' } }; }
    const parents = dependents.get(file.path) ?? [];
    const start = Math.min(result.data.line, file.lines);
    const lines = (await index.readContent(file.path, snapshot)).content.split(/\r?\n/);
    let end = start;
    let bytes = Buffer.byteLength(file.path) + 60 + Buffer.byteLength(lines[start - 1]);
    while (end < Math.min(start + 119, file.lines)) {
        bytes += Buffer.byteLength(lines[end]) + 20;
        if (bytes > 23_500) { break; }
        end++;
    }
    // A single long line is bounded by the index file limit. Never split it.
    const source = formatSource(file, lines, start, end);
    let previous = start;
    let remaining = 23_500 - Buffer.byteLength(file.path) - 60;
    while (previous > 1 && start - previous < 120) {
        remaining -= Buffer.byteLength(lines[previous - 2]) + (previous === start ? 0 : 20);
        if (remaining < 0 && previous !== start) { break; }
        previous--;
    }
    const summarizeLinks = (paths: string[]) => paths.flatMap(target => {
        const linked = byPath.get(target);
        return linked ? [summarize(linked)] : [];
    });
    return { status: 200, body: { file: summarize(file), revision: snapshot.revision, hash: file.hash, lines: file.lines, start, end, previous, source,
        declarations: file.symbols, incoming: summarizeLinks(parents), outgoing: summarizeLinks(file.dependencies),
        counts: { incoming: parents.length, outgoing: file.dependencies.length } } };
}

export function workspaceTrace(snapshot: ContextSnapshot, query: URLSearchParams) {
    const input = traceRequest.safeParse({ from: query.get('from'), to: query.get('to') });
    if (!input.success) { return { status: 400, body: { error: 'Select a starting file and a destination file' } }; }
    const { byPath } = snapshotFiles(snapshot);
    const { from, to } = input.data;
    if (!byPath.has(from) || !byPath.has(to)) { return { status: 404, body: { error: 'A selected file is no longer indexed' } }; }
    const chain = findImportPath(path => byPath.get(path)?.dependencies ?? [], from, to);
    const steps = chain?.map((path, index) => {
        const site = byPath.get(path)?.importSites?.find(item => importTargets(item).includes(chain[index + 1]));
        return { path, line: site?.line };
    });
    return { status: 200, body: { steps: steps ?? null, maxHops: maxImportHops } };
}
