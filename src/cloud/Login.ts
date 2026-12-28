import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';

const style = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10151c;color:#eef4fa;font:16px system-ui,sans-serif}main{max-width:420px;padding:40px}h1{font-size:36px;margin:12px 0}p{color:#b4c2d2;line-height:1.6}a{display:inline-block;padding:13px 20px;background:#a9f078;color:#172313;border-radius:8px;font-weight:650;text-decoration:none}small{display:block;margin-top:24px;color:#8c9bab}`;
export function loginPage(response: ServerResponse, returnTo: string | null) {
    // Only preserve workspace navigation. The OIDC handler independently validates it.
    const target = returnTo && returnTo.length <= 2000 && returnTo.startsWith('/?') ? returnTo : '/?view=dashboard';
    const link = '/auth/sign-in?returnTo=' + encodeURIComponent(target);
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'` });
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · CodeMap</title><style>${style}</style><main><div>CodeMap</div><h1>Your code, connected.</h1><p>Sign in to explore your repositories, maps and agent workspace.</p><a href="${link}">Sign in or create an account</a><p>You’ll continue to our secure account service, then return to CodeMap.</p><small>Powered by NetGarage</small></main></html>`);
}
