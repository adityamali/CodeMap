import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ContextIndex, type ContextSnapshot } from '../../context/ContextIndex';
import { ContextService } from '../../context/ContextService';
import { contextUnit } from '../../context/Sessions';
import { Pilot } from '../Pilot';
import { sharedState } from '../SharedState';
import { recordsDatabase } from './fixtures/records';

const snapshot = { revision: '0123456789abcdef', files: [{ path: 'app.ts', lines: 3, dependencies: [], hash: 'a'.repeat(64) }] } as unknown as ContextSnapshot;
test('hosted sessions and memory survive replacement with workspace and credential isolation', async () => {
    const db = recordsDatabase();
    const service = (workspace = 'gh-1-2', owner = 'one') => new ContextService(new ContextIndex('/unused', '/unused'),
        { shared: sharedState(workspace, owner, db.env, db.request), canWrite: () => true });
    const { sessionId } = await service().sessions.open('Alice');
    const receipt = await service().sessions.issue(sessionId, [contextUnit('key', 'example', [])]);
    await service().sessions.acknowledge(sessionId, receipt!);
    assert.equal((await service().sessions.known(sessionId))[0].key, 'key');
    await assert.rejects(service('gh-1-2', 'other').sessions.known(sessionId));
    await assert.rejects(service('gh-1-3').sessions.known(sessionId));
    const data = { title: 'Example', body: 'Finding', kind: 'finding' as const, sources: [{ path: 'app.ts', start: 1, end: 2 }] };
    const { id } = await service().memory.put(data, sessionId, snapshot);
    assert.equal((await service().memory.search('example', snapshot)).length, 1);
    await assert.rejects(service('gh-1-3').memory.get(id, snapshot));
    const results = await Promise.allSettled([1, 2].map(() => service().memory.put(data, sessionId, snapshot, id, 1)));
    assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
    await service().sessions.reset(sessionId);
    await assert.rejects(service().sessions.known(sessionId));
});

test('hosted catalog rejects concurrent edits and survives process replacement', async () => {
    const db = recordsDatabase();
    const pilot = (key = 'gh-1-2') => new Pilot(new ContextIndex('/unused', '/unused'), key, db.env, db.request);
    await pilot().recover();
    const results = await Promise.allSettled(['A', 'B'].map(name => pilot().mutate({ action: 'component.save', expectedSequence: 0,
        data: { name, owner: 'ops', docs: '', root: '', lifecycle: 'production' } }, snapshot, 'operator')));
    assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
    assert.equal((await pilot().view(snapshot, true)).components.length, 1);
    assert.equal((await pilot('gh-2-2').view(snapshot, true)).components.length, 0);
});

import { AccessLog } from '../AccessLog';
test('workspace budgets span instances and audit failure blocks admission', async () => {
    const db = recordsDatabase();
    const log = () => new AccessLog({ ...db.env, CODEMAP_REQUESTS_PER_MINUTE: '2' }, db.request);
    const requests = await Promise.all([1, 2, 3].map(() => log().admit('one', 'GET map', 'alice')));
    assert.equal(requests.filter(Boolean).length, 2);
    assert.equal(await log().admit('two', 'GET file', 'bob'), true);
    assert.equal([...db.rows.values()].filter(row => row.namespace === 'audit').length, 3);
    db.fail('audit');
    await assert.rejects(log().admit('two', 'GET file', 'bob'));
});
