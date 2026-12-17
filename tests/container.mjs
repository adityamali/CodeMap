import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const { PROBE_URL, PROBE_TOKEN, SAVED_MEMORY } = process.env;
const base = new URL('/workspaces/check/', PROBE_URL);
const headers = { Authorization: 'Bearer ' + PROBE_TOKEN };
assert.equal((await fetch(new URL('map', base))).status, 401);
assert.equal((await fetch(PROBE_URL + '/workbench.js')).status, 200);
for (let round = 0; round < 10; round++) {
    await Promise.all(Array.from({ length: 8 }, async () => {
        const response = await fetch(new URL('network', base), { headers, signal: AbortSignal.timeout(10000) });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).paths, ['main.ts']);
    }));
}
const client = new Client({ name: 'release-check', version: '1' });
async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
}
try {
    await client.connect(new StreamableHTTPClientTransport(new URL('mcp', base), { requestInit: { headers } }));
    if (SAVED_MEMORY) {
        const saved = await call('codemap_memory', { action: 'get', id: SAVED_MEMORY });
        assert.match(JSON.stringify(saved), /Restored finding/);
        console.log('Passed 160 graph reads, access checks and MCP memory recovery');
    } else {
        const { sessionId } = await call('codemap_context', { query: 'greeting' });
        const { id } = await call('codemap_memory', { action: 'put', sessionId, input: {
            kind: 'finding', title: 'Restored finding', body: 'The greeting is exported.',
            sources: [{ path: 'main.ts', start: 1, end: 1 }]
        } });
        assert.ok(id);
        console.log(id);
    }
} finally { await client.close(); }
