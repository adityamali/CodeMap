import type { ServerResponse } from 'node:http';

const examples = [
    { id: 'map', label: 'Dependencies', title: 'Follow an import', description: 'See what imports checkout and which modules checkout imports.' },
    { id: 'impact', label: 'Change impact', title: 'Trace a change', description: 'A pricing change reaches checkout and its callers. Start with the checkout tests.' },
    { id: 'memory', label: 'Agent memory', title: 'Pick up a decision', description: 'The team agreed to reserve inventory before charging a customer. See the source behind that decision.' }
];

function preview() {
    return `<section id="tour" aria-label="Interactive checkout example">
    <fieldset><legend>Explore the checkout example</legend>
    ${examples.map(({ id, label }, index) => `<input type="radio" name="view" id="${id}" ${index === 0 ? 'checked' : ''}><label for="${id}">${label}</label>`).join('')}
    <div class="preview">
      <div class="graph" aria-label="The API and worker import checkout, which imports pricing and inventory">
        <div class="edge left"></div><div class="edge right"></div>
        <code class="api">api.ts</code><code class="worker">worker.ts</code>
        <code class="checkout">checkout.ts</code>
        <code class="pricing">pricing.ts</code><code class="stock">inventory.ts</code>
      </div>
      <div class="inspector">
        <code>src / checkout.ts</code>
        ${examples.map(({ id, title, description }) => `<article class="${id}"><h2>${title}</h2><p>${description}</p></article>`).join('')}
        <pre><span>const</span> total = price(cart)
<span>await</span> reserve(cart)
<span>return</span> charge(total)</pre>
      </div>
    </div></fieldset></section>`;
}

export function loginPage(response: ServerResponse, returnTo: string, failed = false, netGarage = true) {
    const link = '/auth/sign-in?returnTo=' + encodeURIComponent(returnTo);
    const action = netGarage ? 'Continue with NetGarage' : 'Continue with single sign-on';
    const repo = 'https://github.com/adityamali/CodeMap';
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" });
    response.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/codemap-mark.svg">
  <title>CodeMap · Explore your codebase</title><link rel="stylesheet" href="/landing.css"></head>
<body><header><nav aria-label="Main">
<a class="brand" href="/"><img src="/codemap.svg" alt="CodeMap" width="134" height="26"></a>
<a href="#tour">Product</a><a href="${repo}/blob/main/docs/agent-context.md">Docs</a>
<a href="${repo}">GitHub ↗</a><a class="button" href="${link}">Sign in</a>
</nav></header>
<main><section class="hero">
<h1>Your code, <span>connected.</span></h1>
<p>Trace dependencies, see what a change affects, and carry project decisions into your next AI session.</p>
${failed ? '<p class="error" role="alert">Sign-in didn’t finish. Try again to return to your workspace.</p>' : ''}
<div class="actions"><a class="button primary" href="${link}" aria-label="${action}. Sign in or create an account">${action} <b aria-hidden="true">→</b></a>
<a class="button" href="#tour">Explore example</a></div>
</section>
${preview()}
<section class="features" aria-label="Features">
<article><h2>Repository maps</h2><p>Connect GitHub and move from a dependency graph to the exact lines that link two files.</p><a href="${repo}/blob/main/docs/cloud.md">Connect a repository ↗</a></article>
<article><h2>Change impact</h2><p>Find callers and candidate tests for JavaScript and TypeScript before you edit a symbol.</p><a href="${repo}#use-context-from-a-terminal">Explore the CLI ↗</a></article>
<article><h2>Shared context</h2><p>Bring decisions from Codex and Claude Code into a project. Share selected knowledge through MCP.</p><a href="${repo}/blob/main/docs/agent-context.md#import-existing-codex-and-claude-code-chats">Import chat history ↗</a></article>
</section></main><footer><img src="/codemap.svg" alt="CodeMap" width="105" height="20"> <a href="${link}">Open workspace →</a></footer></body></html>`);
}
