export function recordsDatabase() {
    const rows = new Map<string, { key: string; value: any; revision: string; namespace: string; expires?: number }>();
    let failNamespace: string | undefined;
    const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const namespace = url.searchParams.get('namespace')!.slice(3);
        const keyFilter = url.searchParams.get('key');
        const key = keyFilter?.startsWith('eq.') ? keyFilter.slice(3) : undefined;
        const prefix = keyFilter?.startsWith('like.') ? keyFilter.slice(5, -1) : undefined;
        const revision = url.searchParams.get('revision')?.slice(3);
        const expiry = url.searchParams.get('expires')?.slice(4);
        const method = init?.method || 'GET';
        if (failNamespace === namespace && method !== 'GET') { return new Response('', { status: 503 }); }
        const entries = [...rows].filter(([, row]) => row.namespace === namespace && (key === undefined || row.key === key) &&
            (prefix === undefined || row.key.startsWith(prefix)) &&
            (revision === undefined || row.revision === revision) && (expiry === undefined || Number(row.expires ?? Infinity) <= Number(expiry)));
        if (method === 'GET') { const offset = Number(url.searchParams.get('offset'));
            return Response.json(entries.slice(offset, offset + Number(url.searchParams.get('limit') ?? entries.length)).map(([, row]) => structuredClone(row))); }
        if (method === 'DELETE') { for (const [id] of entries) { rows.delete(id); } return Response.json(entries.map(([, row]) => row)); }
        const row = JSON.parse(String(init?.body));
        if (namespace === 'audit') { row.value.recordedAt = new Date().toISOString(); }
        if (Buffer.byteLength(JSON.stringify(row.value)) > 1048576) { return new Response('', { status: 413 }); }
        if (method === 'POST') {
            const id = namespace + ':' + row.key;
            if (rows.has(id)) { return new Response('', { status: 409 }); }
            rows.set(id, row); return Response.json([row]);
        }
        for (const [id] of entries) { rows.set(id, row); }
        return Response.json(entries.map(() => row));
    };
    return { rows, request, fail(namespace?: string) { failNamespace = namespace; },
        env: { SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SECRET_KEY: 'fixture-server-key' } };
}
