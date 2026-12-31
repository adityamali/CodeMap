'use strict';

module.exports = function pilotUI({ accountBilling, byId, enhanceChoice, create: el, getProject, requestJson, connect, agents, explore }) {
    let tab = new URLSearchParams(location.search).get('section') === 'billing' ? 'Billing' : 'Catalog', data, generation = 0;
    let polling;
    const content = byId('pilot-content');
    const status = byId('pilot-status');
    const tabs = ['Catalog', 'Scorecards', 'Templates', 'Workflows', 'Billing'];
    function button(label, action, primary = false) {
        const node = el('button', primary ? 'primary' : 'quiet', label);
        node.type = 'button';
        node.onclick = async () => {
            node.disabled = true; status.textContent = '';
            try { await action(); }
            catch (error) { status.textContent = error.message; status.scrollIntoView({ block: 'nearest' }); }
            finally { node.disabled = false; }
        };
        return node;
    }
    async function api(resource = 'pilot', body) {
        const active = getProject();
        if (!active) { throw new Error('Connect your repository to save changes.'); }
        const result = await requestJson(`/workspaces/${active.id}/${resource}`, {}, { method: body ? 'POST' : 'GET',
            headers: { ...(active.token ? { Authorization: `Bearer ${active.token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}) });
        if (active !== getProject()) { throw new Error('Workspace changed. Reopen the catalog.'); }
        return result;
    }
    function field(form, title, name, value = '', options) {
        const label = el('label', 'pilot-field');
        label.append(el('span', '', title));
        const input = options ? el('select') : el(name === 'instruction' ? 'textarea' : 'input');
        input.name = name;
        if (options) { for (const [value, label] of options) { input.add(new Option(label, value)); } }
        input.value = value;
        if (!options) { input.maxLength = name === 'instruction' ? 4000 : 500; }
        label.append(input); form.append(label);
        if (options) { enhanceChoice(input); }
        return input;
    }
    function formSubmit(form, title, handler) {
        const submit = el('button', 'primary', title); submit.type = 'submit'; form.append(submit);
        form.onsubmit = async event => {
            event.preventDefault(); submit.disabled = true; status.textContent = '';
            try { await handler(Object.fromEntries(new FormData(form))); }
            catch (error) { status.textContent = error.message; status.scrollIntoView({ block: 'nearest' }); }
            finally { submit.disabled = false; }
        };
    }
    function card(title, description) {
        const node = el('section', 'pilot-card');
        node.append(el('h2', '', title));
        if (description) { node.append(el('p', '', description)); }
        return node;
    }
    function empty(title, description) { const node = card(title, description); content.append(node); return node; }
    function download(name, value) {
        const url = URL.createObjectURL(new Blob([typeof value === 'string' ? value : JSON.stringify(value, null, 2)], { type: typeof value === 'string' ? 'text/plain' : 'application/json' }));
        const link = el('a'); link.href = url; link.download = name; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    async function save(action, values = {}) {
        await api('pilot', { action, expectedSequence: data.sequence, ...values });
        if (await show()) { status.textContent = 'Saved.'; }
    }
    function componentForm(item = {}) {
        const node = card(item.id ? 'Edit ' + item.name : 'Add a component', 'A component is a service, library or application. One repository can contain several.');
        const form = el('form', 'pilot-form');
        field(form, 'Component name', 'name', item.name).required = true;
        field(form, 'Component type', 'type', item.type || 'service', [['service', 'Service'], ['library', 'Library'], ['application', 'Application']]);
        const root = field(form, 'Source folder · leave empty for repository root', 'root', item.root);
        root.placeholder = 'services/payments';
        field(form, 'Owner · team or person', 'owner', item.owner).placeholder = 'Platform team';
        field(form, 'Documentation · indexed file path', 'docs', item.docs).placeholder = 'services/payments/README.md';
        field(form, 'Lifecycle', 'lifecycle', item.lifecycle || 'experimental', [['experimental', 'Experimental'], ['production', 'Production'], ['deprecated', 'Deprecated']]);
        formSubmit(form, item.id ? 'Save and verify' : 'Add component', async values => save('component.save', { data: { ...values, ...(item.id ? { id: item.id } : {}) } }));
        node.append(form);
        if (item.id) { node.append(button('Cancel editing', () => render())); }
        content.append(node); form.querySelector('input').focus({ preventScroll: true });
    }
    function catalog() {
        const started = card('Repository setup');
        const checklist = el('ol', 'pilot-checklist');
        for (const [done, label] of [[true, 'Repository connected'], [data.components.some(item => item.owner), 'Component owner'],
            [data.agentVerifiedAt, 'Agent access verified']]) {
            const step = el('li', done ? 'complete' : '');
            step.append(el('span', '', done ? '✓' : '○'), label);
            checklist.append(step);
        }
        started.append(checklist);
        const actions = el('div', 'pilot-actions');
        actions.append(button('Set up agent', agents), button('Explore change impact', explore)); started.append(actions); byId('catalog-setup').append(started);
        const toolbar = el('div', 'pilot-actions');
        toolbar.append(el('h2', '', 'Components (' + data.components.length + ')'));
        if (data.canManage) { toolbar.append(button('Add component', () => { content.replaceChildren(); componentForm(); }, true)); }
        toolbar.append(button('Refresh', show)); content.append(toolbar);
        if (!data.components.length) { empty('Define your first component', 'Choose a repository folder, give it a useful name and assign the team that owns it. Folder suggestions below are unverified.'); }
        for (const item of data.components) {
            const node = card(item.name, `${item.owner || 'Owner needed'} · ${item.type} · ${item.lifecycle} · ${item.files} indexed files`);
            node.append(el('code', '', item.root || 'Repository root'));
            node.append(el('p', '', item.docs ? 'Docs: ' + item.docs : 'Documentation needed'));
            const actions = el('div', 'pilot-actions');
            if (data.canManage) {
                actions.append(button('Edit and verify', () => { content.replaceChildren(); componentForm(item); }));
                actions.append(button('Remove from catalog', () => {
                    const confirm = card('Remove ' + item.name + '?', 'This removes its catalog entry. Source files remain in the repository.');
                    confirm.append(button('Confirm removal', () => save('component.remove', { id: item.id })), button('Keep component', render)); node.append(confirm);
                }));
            }
            node.append(actions); content.append(node);
        }
        if (data.canManage && data.candidates.length) {
            const node = card('Suggested source folders', 'Review these folders before adding them. A folder is not necessarily a service.');
            const actions = el('div', 'pilot-actions');
            for (const root of data.candidates) { actions.append(button(root || 'Repository root', () => { content.replaceChildren(); componentForm({ root, name: root || getProject().id }); })); }
            node.append(actions); content.append(node);
        }
        const freshness = card('Source coverage', 'Last checked ' + new Date(data.checkedAt).toLocaleString());
        freshness.append(el('code', '', 'Index revision ' + data.revision));
        const coverage = data.coverage;
        freshness.append(el('p', '', `${coverage.unresolvedInternal} unresolved relative imports · ${coverage.externalBuiltins} Node built-ins · ${coverage.unclassified} unclassified imports`));
        freshness.append(el('p', '', 'Unclassified imports may be packages, aliases or unresolved project imports. Static imports do not establish runtime service dependencies.'));
        const details = el('details'); details.append(el('summary', '', 'Inspect import examples'));
        for (const item of coverage.examples) { details.append(el('p', '', `${item.path}:${item.line} → ${item.specifier}`)); }
        freshness.append(details); content.append(freshness);
    }
    function scorecards() {
        content.append(el('p', '', 'Four transparent catalog checks. These are metadata checks, not a production-readiness certification.'));
        if (!data.components.length) { empty('Add a component first', 'Scorecards appear once a component is in your catalog.').append(button('Go to catalog', () => switchTab('Catalog'))); }
        for (const item of data.components) {
            const node = card(item.name, item.score + ' of 4 checks passing');
            for (const check of item.checks) {
                const line = el('div', 'pilot-check');
                line.append(el('strong', check.passed ? 'pilot-pass' : '', (check.passed ? '✓ ' : '○ ') + check.name), el('span', '', check.detail)); node.append(line);
            }
            if (data.canManage) { node.append(button('Review metadata', () => { content.replaceChildren(); componentForm(item); })); }
            content.append(node);
        }
    }
    function templates() {
        for (const template of data.templates) {
            const node = card(template.name, template.description);
            if (data.canManage) { node.append(button('Use template', () => {
                content.replaceChildren();
                const form = el('form', 'pilot-form');
                field(form, 'Name', 'name').required = true; field(form, 'Owner', 'owner').required = true; field(form, 'Source folder', 'root');
                formSubmit(form, 'Preview files', async values => {
                    const result = await api('pilot', { action: 'template.render', data: { ...values, template: template.id } });
                    const preview = card('Review generated files', 'Download the file bundle, extract the files and commit them through your normal review process.');
                    for (const [name, value] of Object.entries(result.files)) {
                        preview.append(el('h3', '', name), el('pre', 'pilot-preview', value), button('Download ' + name, () => download(name, value)));
                    }
                    preview.append(button('Download file bundle', () => download(result.name + '.json', result.files)), button('Back to templates', render));
                    content.replaceChildren(preview);
                });
                content.append(form);
            })); }
            content.append(node);
        }
    }
    function newJob(kind) {
        content.replaceChildren();
        const node = card(kind === 'fleet' ? 'Plan a fleet change' : 'Plan agent tasks', kind === 'fleet' ?
            'Preview a literal text replacement across components in this repository. Review the exact files before approval.' :
            'Create one task per component. Your configured runner chooses the coding agent and isolates its work.');
        const form = el('form', 'pilot-form');
        field(form, 'Job title', 'title').required = true;
        field(form, 'Instructions for the runner', 'instruction').required = true;
        if (kind === 'fleet') { field(form, 'Find exact text', 'find').required = true; field(form, 'Replace with', 'replace'); }
        const choices = el('fieldset', 'pilot-choices'); choices.append(el('legend', '', 'Target components'));
        for (const component of data.components) {
            const label = el('label'); const input = el('input'); input.type = 'checkbox'; input.name = 'components'; input.value = component.id;
            label.append(input, document.createTextNode(component.name)); choices.append(label);
        }
        form.append(choices);
        formSubmit(form, 'Create reviewable draft', async values => {
            const components = new FormData(form).getAll('components'); delete values.components;
            if (!components.length) { throw new Error('Select at least one component.'); }
            await save('job.create', { data: { ...values, components, kind } });
        });
        node.append(form, button('Cancel', render)); content.append(node);
    }
    function workflows() {
        content.append(button('Refresh job status', show));
        if (data.jobs.some(job => job.status === 'running')) {
            polling = setTimeout(() => {
                if (!byId('pilot-page').hidden && !document.hidden && !content.querySelector('form')) { void show(); }
            }, 3000);
        }
        content.append(el('p', '', data.runner ? 'Runner connected. Review each draft before approving execution. Tasks and source previews are sent to your operator-configured runner.' :
            'Create and export plans now. Execution requires an operator-configured HTTPS runner. Source files are unchanged until a runner executes an approved job.'));
        if (data.canManage && data.components.length) {
            const actions = el('div', 'pilot-actions'); actions.append(button('New fleet change', () => newJob('fleet'), true), button('New agent job', () => newJob('agent'))); content.append(actions);
        }
        if (!data.components.length) { empty('Choose your targets first', 'Add a component in the catalog before planning work.').append(button('Go to catalog', () => switchTab('Catalog'))); }
        if (!data.jobs.length) { empty('No jobs yet', 'Fleet changes have file-by-file previews. Agent jobs keep component tasks together with a durable result.'); }
        for (const job of [...data.jobs].reverse()) {
            const node = card(job.title, `${job.kind === 'fleet' ? 'Fleet change' : 'Agent job'} · ${job.status} · ${job.tasks.length} component tasks`);
            node.append(el('code', '', 'Revision ' + job.revision));
            const detail = el('details'); detail.append(el('summary', '', 'Review tasks' + (job.preview.length ? ' and ' + job.preview.length + ' file changes' : '')));
            for (const task of job.tasks) { detail.append(el('h3', '', task.name), el('p', '', task.instruction)); }
            for (const file of job.preview) {
                const files = el('details'); files.append(el('summary', '', file.path + ' · ' + file.occurrences + ' replacements'), el('h3', '', 'Before'),
                    el('pre', 'pilot-preview', file.before), el('h3', '', 'After'), el('pre', 'pilot-preview', file.after)); detail.append(files);
            }
            node.append(detail);
            if (job.output) { node.append(el('pre', 'pilot-preview', job.output)); }
            const actions = el('div', 'pilot-actions'); actions.append(button('Export plan', () => download(job.id + '.json', job)));
            if (data.canManage && job.status === 'draft') {
                const approve = button('Review execution', () => {
                    const review = card('Approve ' + job.title + '?', 'The configured runner will receive these tasks and source previews. It may modify source in its own checkout. Verify the target revision and runner policy before proceeding.');
                    review.append(button('Approve and execute', async () => { await api('execute', { id: job.id }); await show(); }), button('Keep as draft', render)); node.append(review);
                }, true);
                approve.disabled = !data.runner || job.revision !== data.revision;
                if (job.revision !== data.revision) { node.append(el('p', '', 'Source changed. Create a fresh draft before execution.')); }
                actions.append(approve, button('Cancel draft', () => save('job.cancel', { id: job.id })));
            }
            if (data.canManage && job.status !== 'running') { actions.append(button('Archive', () => save('job.archive', { id: job.id }))); }
            node.append(actions); content.append(node);
        }
        if (data.audit.length) {
            const details = el('details'); details.append(el('summary', '', 'Recent administration activity'));
            for (const event of data.audit) { details.append(el('p', '', `${new Date(event.at).toLocaleString()} · ${event.actor} · ${event.action}`)); }
            content.append(details);
        }
    }
    function billing() {
        const node = card('Workspace subscription', 'Billing applies to this workspace. Core catalog and context features remain available without a subscription.');
        node.append(el('h3', '', 'Status: ' + data.billing.status));
        if (!data.billing.configured) { node.append(el('p', '', 'Billing is not enabled on this deployment. An operator must configure Stripe, a recurring price and the public origin.')); }
        if (data.billing.checkedAt) { node.append(el('p', '', 'Last verified with Stripe ' + new Date(data.billing.checkedAt).toLocaleString())); }
        if (data.canManage && data.billing.configured) {
            const redirect = async action => {
                const result = await api('billing', { action });
                if (result.url) {
                    const url = new URL(result.url);
                    if (url.protocol !== 'https:' || !['checkout.stripe.com', 'billing.stripe.com'].includes(url.hostname)) { throw new Error('Unexpected billing destination'); }
                    window.location.assign(url.href);
                }
            };
            node.append(button(data.billing.status === 'free' ? 'Review subscription in Stripe' : 'Manage subscription', () => redirect(data.billing.status === 'free' ? 'checkout' : 'portal'), true),
                button('Refresh payment status', async () => { await api('billing', { action: 'refresh' }); await show(); }));
            node.append(el('p', '', 'Stripe displays your configured price, interval and payment terms before purchase. Return here and refresh to verify changes.'));
            if (data.billing.managed) {
                node.append(button('Release billing connection', async () => { await api('billing', { action: 'release' }); await show(); }));
                node.append(el('p', '', 'Before disconnecting a paid workspace, cancel its subscription in Stripe, then release the billing connection. This verifies cancellation and expires any open checkout.'));
            }
        }
        if (!data.canManage) { node.append(el('p', '', 'Ask a repository administrator to manage billing.')); }
        content.append(node);
    }
    function switchTab(next) {
        if (next === 'Billing' && !data?.billing?.configured && accountBilling()) { return; }
        tab = next; render();
    }
    function render() {
        clearTimeout(polling);
        status.textContent = ''; content.replaceChildren(); byId('catalog-setup').replaceChildren();
        byId('pilot-subtitle').textContent = '';
        byId('pilot-tabs').replaceChildren(...tabs.map(name => {
            const node = button(name, () => switchTab(name)); node.setAttribute('aria-pressed', String(tab === name)); return node;
        }));
        if (!getProject()) {
            empty('Connect your repository', 'Connect a workspace to save ownership, use templates and plan work.').append(button('Connect repository', connect, true)); return;
        }
        if (!data) { return; }
        byId('pilot-subtitle').textContent = (getProject().name || getProject().id) + ' · ' + (data.canManage ? 'Administrator' : 'Read only');
        ({ Catalog: catalog, Scorecards: scorecards, Templates: templates, Workflows: workflows, Billing: billing })[tab]();
    }
    async function show() {
        const version = ++generation; data = undefined; render();
        if (!getProject()) { return; }
        status.textContent = 'Loading workspace…';
        try { const result = await api(); if (version !== generation) { return false; } data = result; render(); return true; }
        catch (error) { if (version === generation) { status.textContent = error.message; content.append(button('Try again', show)); } }
        return false;
    }
    return { show };
};
