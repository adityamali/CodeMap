import { promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

const githubDevice = 'https://github.com/login/device';
const deviceSchema = z.object({ device_code: z.string().min(1), user_code: z.string().regex(/^[A-Z0-9-]+$/),
    interval: z.number().positive().max(60), expires_in: z.number().positive().max(1800) });
const tokenSchema = z.object({ access_token: z.string().regex(/^ghu_[a-zA-Z0-9_.=-]+$/), expires_in: z.number().positive().optional() });

async function checkedFetch(url: URL | string, options: RequestInit = {}): Promise<Response> {
    return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
}

async function authorize(clientId: string) {
    const headers = { Accept: 'application/json' };
    const request = await checkedFetch(`${githubDevice}/code`, { method: 'POST', headers, body: new URLSearchParams({ client_id: clientId }) });
    if (!request.ok) { throw new Error('GitHub sign-in could not start. Check that the app enables Device Flow.'); }
    const device = deviceSchema.parse(await request.json());
    console.log(`Open ${githubDevice} and enter ${device.user_code}.`);
    let interval = device.interval * 1000;
    const expires = Date.now() + device.expires_in * 1000;
    while (Date.now() + interval < expires) {
        await delay(interval);
        const response = await checkedFetch('https://github.com/login/oauth/access_token', { method: 'POST', headers,
            body: new URLSearchParams({ client_id: clientId, device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
        const data = await response.json();
        if (data.error === 'authorization_pending') { continue; }
        if (data.error === 'slow_down') { interval += 5000; continue; }
        const token = tokenSchema.safeParse(data);
        if (!response.ok || !token.success) { throw new Error('GitHub sign-in was not completed'); }
        return token.data;
    }
    throw new Error('GitHub sign-in expired');
}

async function main() {
    const [host, installationId, repository, tokenFile] = process.argv.slice(2);
    if (!host || !installationId || !repository || !tokenFile) {
        throw new Error('Usage: npm run cloud:connect -- <CodeMap URL> <installation ID> <owner/repository> <new token file>');
    }
    const server = new URL(host);
    const local = server.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(server.hostname);
    if ((!local && server.protocol !== 'https:') || server.username || server.password) {
        throw new Error('Use an HTTPS CodeMap URL or an HTTP localhost URL');
    }
    const config = await checkedFetch(new URL('/github/config', server));
    if (!config.ok) { throw new Error('GitHub enrollment is unavailable on this CodeMap server'); }
    const { clientId } = z.object({ clientId: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/) }).parse(await config.json());
    const token = await authorize(clientId);
    const endpoint = new URL('/github/workspaces', server);
    endpoint.search = new URLSearchParams({ installationId, repository }).toString();
    const enrolled = await checkedFetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token.access_token}` } });
    if (enrolled.status === 403) { throw new Error('Install the GitHub App on this repository and sign in with a user who can read it'); }
    if (!enrolled.ok) { throw new Error(`CodeMap enrollment failed with HTTP ${enrolled.status}`); }
    const { mcp } = z.object({ mcp: z.string().regex(/^\/workspaces\/gh-\d+-\d+\/mcp$/) }).parse(await enrolled.json());
    await fs.writeFile(tokenFile, `${token.access_token}\n`, { mode: 0o600, flag: 'wx' });
    console.log(`Workspace endpoint ${new URL(mcp, server)}`);
    console.log(`GitHub access token saved to ${tokenFile}.`);
    if (token.expires_in) { console.log(`GitHub sign-in expires in ${Math.floor(token.expires_in / 60)} minutes.`); }
}

void main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
