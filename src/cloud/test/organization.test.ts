import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Organization } from '../Organization';
import { Records } from '../Records';
import { recordsDatabase } from './fixtures/records';
import { NetGarageAuth } from '../NetGarageAuth';

test('membership follows issuer and team installation boundaries and revocation takes effect on the next request', async () => {
    const db = recordsDatabase(), issuer = 'https://sso.example';
    const store = new Records('organization-directory', db.env, db.request);
    const directory = new Organization({ ...db.env, CODEMAP_ORGANIZATION: 'north' }, issuer, db.request);
    const policy = { issuer, teams: [{ name: 'ops', installations: [17] }, { name: 'other', installations: [18] }],
        members: [{ subject: 'alice', generation: randomUUID(), role: 'viewer', teams: ['ops'] }] };
    await store.set('north', policy);
    const member = (await directory.member('alice'))!;
    assert.equal(member.role, 'viewer');
    assert.ok(member.allows('gh-17-42'));
    assert.ok(!member.allows('gh-18-42'));
    assert.equal(await directory.member('bob'), undefined);
    await store.set('north', { ...policy, members: [] });
    assert.equal(await directory.member('alice'), undefined);
    await store.set('north', { ...policy, issuer: 'https://other.example' });
    await assert.rejects(directory.member('alice'));
    await store.set('north', { ...policy, members: [...policy.members, ...policy.members] });
    await assert.rejects(directory.member('alice'));
    await assert.rejects(NetGarageAuth.configure({ CODEMAP_OIDC_ISSUER: issuer }));
    await assert.rejects(NetGarageAuth.configure({ CODEMAP_ORGANIZATION: 'north', CODEMAP_OIDC_ISSUER: 'http://sso.example' }));
});
