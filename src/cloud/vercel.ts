import { promises as fs } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createCloudServer } from './server';
import { waitUntil } from '@vercel/functions';

let pending: ReturnType<typeof createCloudServer> | undefined;
export default async function handler(request: IncomingMessage, response: ServerResponse) {
    try {
        pending ??= (async () => {
            if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY || process.env.CODEMAP_REQUIRE_AUTH !== '1') {
                throw new Error('Hosted storage and authentication are mandatory');
            }
            const directory = '/tmp/codemap';
            await fs.mkdir(directory, { recursive: true, mode: 0o700 });
            return createCloudServer({ ...process.env, CODEMAP_STATE_DIR: directory, VERCEL: '1', CODEMAP_WORKSPACES: '[]' }, { waitUntil });
        })().catch(error => { pending = undefined; throw error; });
        const server = await pending;
        await server.handleRequest(request, response);
    } catch {
        console.error('CodeMap hosted request failed');
        if (!response.headersSent) {
            response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            response.end(JSON.stringify({ error: 'CodeMap is temporarily unavailable. Please retry.' }));
        } else if (!response.writableEnded) { response.destroy(); }
    }
}
