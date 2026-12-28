// Operator-only full reconciliation. Review a dry run before applying a replacement.
const { Records } = require('../out/cloud/Records');
const { directorySchema } = require('../out/cloud/Organization');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');

async function reconcile() {
    const id = process.env.CODEMAP_ORGANIZATION;
    if (!id || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) || !process.env.SUPABASE_URL) { throw Error('Missing organization or server storage'); }
    const store = new Records('organization-directory');
    const previous = await store.get(id);
    const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    if (data.issuer !== (process.env.CODEMAP_OIDC_ISSUER ?? 'https://auth.netgarage.in/api/oidc')) { throw Error('Unexpected issuer'); }
    for (const member of data.members) {
        const old = previous?.members.find(item => item.subject === member.subject);
        member.generation = old && old.role === member.role && previous.issuer === data.issuer &&
            isDeepStrictEqual(old.teams, member.teams) && isDeepStrictEqual(previous.teams, data.teams) ? old.generation : randomUUID();
    }
    const next = directorySchema.parse(data);
    const retained = next.members.filter(m => previous?.members.some(old => old.generation === m.generation)).length;
    console.log({ retained, invalidated: (previous?.members.length ?? 0) - retained, provisioned: next.members.length - retained });
    if (process.argv[3] !== '--apply') { return; }
    await store.update(id, current => {
        if (!isDeepStrictEqual(current, previous)) { throw Error('Directory changed concurrently'); }
        return next;
    });
}
reconcile().catch(() => { console.error('Directory reconciliation failed. Check policy, issuer and storage.'); process.exitCode = 1; });
