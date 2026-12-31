import type { Price } from './Pricing';
import type { ServerResponse } from 'node:http';

const repo = 'https://github.com/adityamali/CodeMap';
const docs = repo + '/blob/main/docs/agent-context.md';
const email = 'adityamali@netgarage.in';
const contact = 'mailto:' + email;
const title = 'CodeMap – Codebase visualization and AI agent memory';
const description = 'Visualize GitHub dependencies, trace the impact of code changes, and share project decisions across Codex and Claude Code sessions with CodeMap.';
const icons = {
    arrow: 'M4 12h16m-6-6 6 6-6 6',
    out: 'M5 19 19 5M6 5h13v13',
    play: 'M7 4v16l13-8Z',
    branch: 'M6 8v8M18 8c0 6-12 2-12 8M3 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
    map: 'M3 3h6v6H3zM15 15h6v6h-6zM9 6h5a4 4 0 0 1 4 4v5M6 9v5a4 4 0 0 0 4 4h5',
    impact: 'M4 13 10 3v7h9l-7 11v-8z',
    memory: 'M3 6l9-4 9 4-9 4zM3 12l9 4 9-4M3 18l9 4 9-4',
    code: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16',
    check: 'M4 12l5 5 11-11'
};
function icon(name: keyof typeof icons) {
    return `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[name]}"/></svg>`;
}

const examples = [
    { id: 'map', label: 'Dependencies', title: 'Follow an import', description: 'Both the API and the background worker call checkout. Open checkout.ts to see where it gets prices and reserves stock.',
        files: ['api.ts', 'worker.ts', 'checkout.ts', 'pricing.ts', 'inventory.ts'],
        detail: '<pre><span>const</span> total = price(cart)\n<span>await</span> reserve(cart)\n<span>return</span> charge(total)</pre>' },
    { id: 'impact', label: 'Change impact', title: 'Trace a change', description: 'Changing how price() rounds totals? Check both checkout and refunds. Start with the tests that import those modules.',
        files: ['cart.test.ts', 'refund.test.ts', 'pricing.ts', 'checkout.ts', 'refund.ts'],
        detail: '<ul><li>cart.test.ts</li><li>refund.test.ts</li></ul>' },
    { id: 'memory', label: 'Agent memory', title: 'Pick up a decision', description: 'A teammate saved why checkout reserves inventory first. The next agent can retrieve that decision before editing the payment flow.',
        files: ['Codex', 'Claude Code', 'Decision', 'checkout.ts', 'inventory.ts'],
        detail: '<blockquote>Reserve stock before charging. If the last item sells out, the customer never needs a refund.</blockquote>' }
] as const;

function preview() {
    return `<section id="tour" aria-labelledby="tour-title">
    <div class="section-title"><div><small>Interactive demo</small><h2 id="tour-title">What happens if I change this?</h2></div>
    <p>Try three ways to investigate a checkout flow. No sign-in required.</p></div>
    <fieldset><legend>Explore the checkout example</legend>
    <div class="bar"><span>${icon('code')}storefront</span><span>${icon('branch')}main</span><span>Example repository</span></div>
    ${examples.map(({ id, label }, index) => `<input type="radio" name="view" id="${id}" ${index === 0 ? 'checked' : ''}><label for="${id}">${icon(id)}${label}</label>`).join('')}
    ${examples.map(({ id, files, title, description, detail }) => `<div class="preview ${id}">
      <div class="graph">
        <svg viewBox="0 0 600 300" preserveAspectRatio="none" aria-hidden="true">
        ${id === 'impact' ? `<path d="M96 150H165Q185 150 185 130V99Q185 79 205 79H504M165 150Q185 150 185 170V201Q185 221 205 221H504"/>
        <circle cx="400" cy="79" r="4"/><circle cx="400" cy="221" r="4"/>` : `<path d="M96 79H169Q187 79 187 97V132Q187 150 205 150H300M96 221H169Q187 221 187 203V168Q187 150 205 150"/>
        <path d="M300 150H395Q413 150 413 132V97Q413 79 431 79H504M395 150Q413 150 413 168V203Q413 221 431 221H504"/>
        <circle cx="187" cy="115" r="4"/><circle cx="413" cy="185" r="4"/>`}</svg>
        ${files.map((file, i) => `<code class="node n${i}">${file}</code>`).join('')}
      </div>
      <article><small>${id === 'memory' ? 'Shared note' : 'src / ' + files[2]}</small><h3>${title}</h3><p>${description}</p>${detail}</article>
    </div>`).join('')}
    </fieldset></section>`;
}

const faq = [
    ['Can I map a private GitHub repository?', 'Yes. Sign in, connect GitHub, and grant the CodeMap GitHub App access to the repositories you choose. Your organization may require an administrator to approve the installation.'],
    ['What does CodeMap store?', 'The hosted workspace indexes a snapshot of the repository, including file contents and their relationships. It stores shared notes separately. For code that needs to stay on your machine, use the local VS Code extension or CLI.'],
    ['Does CodeMap upload my AI chats?', 'Connecting GitHub does not upload chat history. The local importer finds relevant Codex and Claude Code conversations for your checkout. Review the notes locally and choose what to publish to the shared workspace.'],
    ['Which changes can I trace?', 'Follow imports between indexed files. For JavaScript and TypeScript, inspect callers and candidate tests for a symbol. Static analysis can miss dynamic references, so run your tests before merging.'],
    ['How much does CodeMap cost?', `CodeMap is free for individual users. For heavy usage or a large team, contact <a href="${contact}">${email}</a> for pricing.`]
];

export function loginPage(response: ServerResponse, returnTo: string, origin: string, failed = false, netGarage = true, home = false, offers: Price[] = []) {
    const currency = offers[0]?.currency;
    const local = offers.filter(price => price.currency === currency);
    const format = (price: Price) => price.currency + ' ' + (price.amount / 100).toLocaleString('en-US');
    const plans = ['Pro','Team'].map(tier => {
        const available = local.filter(price => price.tier === tier);
        if (!available.length) { return ''; }
        return `<p><strong>${tier}${tier === 'Team' ? ' per seat' : ''}</strong><br>${available.map(p =>
            format(p) + (p.period === 'monthly' ? '/month' : '/year')).join(' or ')}<br>${tier === 'Team'
                ? '100 repositories and 50,000 monthly context calls per seat, pooled.'
                : '25 repositories and 25,000 monthly context calls.'}</p>`;
    }).join('');
    const upgrade = '/auth/sign-in?returnTo=' + encodeURIComponent('/?view=dashboard&page=settings&section=billing');
    const link = '/auth/sign-in?returnTo=' + encodeURIComponent(returnTo);
    const action = netGarage ? 'Continue with NetGarage' : 'Continue with single sign-on';
    const canonical = origin + '/';
    const schema = { '@context': 'https://schema.org', '@type': 'WebApplication', name: 'CodeMap', url: canonical,
        applicationCategory: 'DeveloperApplication', operatingSystem: 'Web', description, image: canonical + 'codemap-preview.png',
        sameAs: repo, offers: { '@type': 'Offer', name: 'Individual access', price: '0', url: canonical },
        featureList: ['Dependency graphs', 'Change impact analysis', 'Shared agent memory'] };
    const logo = '<img src="/codemap.svg" alt="CodeMap" width="134" height="26">';
    const start = `<a class="button primary" href="${link}" aria-label="Map your repository. ${action}. Sign in or create an account">Map your repository ${icon('arrow')}</a>`;
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', Vary: 'Cookie',
        'X-Robots-Tag': home ? 'index, follow' : 'noindex, follow',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" });
    response.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><meta name="description" content="${description}">
<link rel="canonical" href="${canonical}"><meta name="theme-color" content="#101111">
<meta property="og:type" content="website"><meta property="og:site_name" content="CodeMap">
<meta property="og:title" content="${title}"><meta property="og:description" content="${description}">
<meta property="og:url" content="${canonical}"><meta property="og:image" content="${canonical}codemap-preview.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="CodeMap — See how your code connects.">
<meta name="twitter:card" content="summary_large_image">
${home ? `<script type="application/ld+json">${JSON.stringify(schema)}</script>` : ''}
<link rel="icon" type="image/svg+xml" href="/codemap-mark.svg"><link rel="stylesheet" href="/landing.css">
<script defer src="/landing.js"></script></head>
<body><a class="skip" href="#main">Skip to content</a>
<header><nav aria-label="Main"><a class="brand" href="/">${logo}</a>
<a href="#tour">Product</a><a href="#teams">Pricing</a><a href="#faq">FAQ</a><a href="${docs}">Docs ${icon('out')}</a>
<a class="github" href="${repo}">GitHub ${icon('out')}</a><a class="button" href="${link}">Sign in ${icon('arrow')}</a>
</nav></header>
<main id="main">
${failed ? '<p class="error" role="alert">Sign-in didn’t finish. Try again to return to your workspace.</p>' : ''}
<section class="hero">
<div><a class="badge" href="${repo}">${icon('branch')} Open source on GitHub ${icon('out')}</a>
<h1>See how your<br>code <em>connects.</em></h1>
<p>Turn a GitHub repository into an interactive dependency map. Trace changes and give your AI agents the decisions behind the code.</p>
<div class="actions">${start}<a class="button" href="#tour">${icon('play')} Try the demo</a></div>
<div class="hint">Free for individual users · ${action}</div></div>
<img class="layers" src="/code-layers.svg" width="720" height="600" fetchpriority="high" alt="">
</section>
${preview()}
<section id="workflow"><small>Getting started</small><h2>From a repository to a shared map</h2>
<ol>${[
    ['branch', 'Connect GitHub', 'Choose a repository and let CodeMap index its files and imports. Open the graph in your browser.'],
    ['map', 'Follow a dependency', 'Search for a file, trace an import path, and open the source beside the graph. Check which tests might cover a change.'],
    ['memory', 'Keep the reasoning', 'Share a decision with your team. Connect an MCP client so your next Codex or Claude Code session can find it.']
].map(([symbol, heading, body], i) => `<li><div>${icon(symbol as keyof typeof icons)}<small>0${i + 1}</small></div><h3>${heading}</h3><p>${body}</p></li>`).join('')}</ol>
<a class="text-link" href="${docs}">Read the agent setup guide ${icon('out')}</a></section>
<section id="teams" aria-labelledby="pricing-title"><div><small>Pricing</small><h2 id="pricing-title">Free for individual users.</h2>
<p>${plans ? 'Connect up to 3 hosted repositories and make 2,000 context calls per month.' : 'Sign in and connect a GitHub repository to start mapping your code.'}</p>
<a class="button primary" href="${link}">Get started for free ${icon('arrow')}</a></div>
<div class="contact"><h3>Heavy users and large teams</h3>
${plans ? `${plans}<a class="button" href="${upgrade}">Choose a plan ${icon('arrow')}</a><p>For custom limits or enterprise inquiries, contact</p>` :
    '<p>Tell us how many people and repositories you work with, and we’ll discuss pricing for your usage.</p>'}
<a class="text-link" href="${contact}">${email} ${icon('out')}</a></div></section>
<section id="faq"><div><small>FAQ</small><h2>Before you connect</h2></div><div>${faq.map(([q,a])=>`<details><summary>${q}</summary><p>${a}</p></details>`).join('')}</div></section>
<section class="finish"><h2>Explore your own <em>codebase.</em></h2><p>Start with the repository you work in every day.</p><a class="button primary" href="${link}">Open CodeMap ${icon('arrow')}</a></section>
</main>
<footer><a class="brand" href="/">${logo}</a><a href="${repo}">GitHub</a><a href="${docs}">Documentation</a><a href="#teams">Pricing</a><a href="${contact}">Contact</a></footer>
</body></html>`);
}
