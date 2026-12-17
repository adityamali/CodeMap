import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function requireId(id: string): void {
    if (!uuidPattern.test(id)) { throw new Error('Invalid ID'); }
}

async function resolveStorageDirectory(root: string, segments: string[], create: boolean): Promise<string> {
    let directory = await fs.realpath(root);
    for (const segment of ['.codemap', ...segments]) {
        if (!/^[a-zA-Z0-9-]+$/.test(segment) && segment !== '.codemap') { throw new Error('Invalid storage directory'); }
        directory = path.join(directory, segment);
        if (create) {
            await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
            });
        }
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) { throw new Error('Context storage must be a regular directory, not a symlink'); }
    }
    return directory;
}

export function storageDirectory(root: string, ...segments: string[]): Promise<string> {
    return resolveStorageDirectory(root, segments, true);
}

export function existingStorageDirectory(root: string, ...segments: string[]): Promise<string> {
    return resolveStorageDirectory(root, segments, false);
}

export async function readJson(file: string): Promise<unknown> {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) { throw new Error('Invalid context state file'); }
    return JSON.parse(await fs.readFile(file, 'utf8'));
}

// Publish complete immutable records with no overwrite; concurrent writers cannot lose updates.
export async function publish(file: string, value: unknown): Promise<void> {
    const temporary = path.join(path.dirname(file), `${randomUUID()}.tmp`);
    try {
        await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        await fs.link(temporary, file);
    } finally { await fs.rm(temporary, { force: true }); }
}

export function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
