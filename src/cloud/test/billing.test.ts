import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Billing } from '../Billing';
import { recordsDatabase } from './fixtures/records';

function fixture() {
    const db = recordsDatabase();
    const env = { ...db.env, RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'api-test-secret',
        RAZORPAY_WEBHOOK_SECRET: 'webhook-test-secret',
        RAZORPAY_PLANS: JSON.stringify({ USD_Pro_monthly: 'plan_Pro', INR_Team_yearly: 'plan_Team' }) };
    let posts = 0;
    let wrongPrice = false;
    let entity: Record<string, unknown> = {};
    const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.host === 'fixture.supabase.co') { return db.request(input, init); }
        assert.equal(url.origin, 'https://api.razorpay.com');
        assert.equal(init?.redirect, 'error');
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Basic ' + Buffer.from('rzp_test_fixture:api-test-secret').toString('base64'));
        if (url.pathname.startsWith('/v1/plans/')) {
            const team = url.pathname.endsWith('Team');
            return Response.json({ period: team ? 'yearly' : 'monthly', interval: 1,
                item: { amount: wrongPrice ? 1 : team ? 999000 : 900, currency: team ? 'INR' : 'USD' } });
        }
        if (url.pathname === '/v1/subscriptions') {
            posts++;
            entity = { ...JSON.parse(String(init?.body)), id: 'sub_123', status: 'created', paid_count: 0,
                current_end: null, short_url: 'https://rzp.io/rzp/test' };
        } else if (url.pathname.endsWith('/cancel')) {
            assert.equal(JSON.parse(String(init?.body)).cancel_at_cycle_end, true);
        } else { assert.equal(url.pathname, '/v1/subscriptions/sub_123'); }
        return Response.json(entity);
    };
    const billing = new Billing(env, request);
    const event = () => {
        const body = Buffer.from(JSON.stringify({ event: 'subscription.charged', payload: { subscription: { entity } } }));
        return { body, signature: createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex') };
    };
    const active = () => Object.assign(entity, { status: 'active', current_end: Math.floor(Date.now()/1000) + 86400, paid_count: 1 });
    async function summary(account: string) {
        const info = await billing.summary(account);
        assert.ok(info.enabled);
        return info;
    }
    return { db, billing, event, active, env, summary, get entity() { return entity; }, posts: () => posts, mismatch() { wrongPrice = true; } };
}
const pro = { action: 'checkout', code: 'USD_Pro_monthly', seats: 1 };

test('Razorpay checkout validates the price, serializes duplicate requests and grants nothing until verified', async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.billing.operate('owner', pro), f.billing.operate('owner', pro)]);
    assert.ok(results.some(r => r.status === 'fulfilled'));
    assert.equal(f.posts(), 1);
    assert.deepEqual(await f.billing.operate('owner', pro), { url: 'https://rzp.io/rzp/test' });
    assert.equal(f.posts(), 1);
    assert.equal((await f.summary('owner')).tier, 'Free');
    assert.equal(f.entity.total_count, 120);
    assert.equal(f.entity.quantity, 1);
    await assert.rejects(f.billing.operate('owner', { ...pro, seats: 2 }));
    await assert.rejects(f.billing.operate('owner', { ...pro, amount: 1 }));
    await assert.rejects(f.billing.operate('other', { action: 'cancel', subscription: 'sub_123' }));
    const g = fixture(); g.mismatch();
    await assert.rejects(g.billing.operate('owner', pro), /mismatch/);
    assert.equal(g.posts(), 0);
});

test('Razorpay verifies raw signatures, payment, seats, current state, cancellation and expiration', async () => {
    const f = fixture();
    await f.billing.operate('owner', pro);
    const old = f.event();
    f.active();
    await assert.rejects(f.billing.webhook(Buffer.concat([old.body, Buffer.from(' ')]), old.signature), /signature/);
    await assert.rejects(f.billing.webhook(old.body, ''), /signature/);
    f.entity.quantity = 10;
    await assert.rejects(f.billing.webhook(old.body, old.signature), /match/);
    f.entity.quantity = 1;
    f.entity.paid_count = 0;
    await f.billing.webhook(old.body, old.signature);
    assert.equal((await f.summary('owner')).tier, 'Free');
    f.active();
    const paid = f.event();
    await f.billing.webhook(paid.body, paid.signature);
    await f.billing.webhook(paid.body, paid.signature);
    assert.equal((await f.summary('owner')).tier, 'Pro');
    await f.billing.operate('owner', { action: 'cancel', subscription: 'sub_123' });
    assert.equal((await f.summary('owner')).subscription?.cancelling, true);
    assert.equal((await f.summary('owner')).tier, 'Pro');
    f.entity.current_end = 123;
    await f.billing.operate('owner', { action: 'refresh' });
    assert.equal((await f.summary('owner')).tier, 'Free');
    f.entity.status = 'cancelled';
    const cancelled = f.event();
    await f.billing.webhook(cancelled.body, cancelled.signature);
    f.active();
    await f.billing.webhook(old.body, old.signature);
    assert.equal((await f.summary('owner')).tier, 'Free');
});

test('Team seats require a single-use invitation, pool usage and can be revoked', async () => {
    const f = fixture();
    await f.billing.operate('owner', { action: 'checkout', code: 'INR_Team_yearly', seats: 2 });
    assert.equal(f.entity.total_count, 10);
    assert.equal(f.entity.quantity, 2);
    f.active();
    await f.billing.operate('owner', { action: 'refresh' });
    const { invite } = await f.billing.operate('owner', { action: 'invite' }) as { invite: string };
    await f.billing.operate('second', { action: 'join', invite });
    await assert.rejects(f.billing.operate('third', { action: 'join', invite }));
    await assert.rejects(f.billing.operate('second', { action: 'invite' }));
    await assert.rejects(f.billing.operate('second', pro));
    await f.billing.consume('second');
    await f.billing.consume('owner');
    const owner = await f.summary('owner');
    assert.equal(owner.used, 2);
    assert.equal(owner.requests, 100000);
    assert.equal((await f.summary('second')).subscription, undefined);
    await f.billing.operate('owner', { action: 'remove', member: owner.members![0] });
    assert.equal((await f.summary('second')).tier, 'Free');
});

test('Repository and monthly capacity are isolated and never silently bill overages', async () => {
    const f = fixture();
    for (const id of ['a','a','b','c']) { await f.billing.reserve('alice', id); }
    await assert.rejects(f.billing.reserve('alice', 'd'), /limit/);
    await f.billing.release('b');
    await f.billing.reserve('alice', 'd');
    await f.billing.consume('alice');
    const account = [...f.db.rows.values()].find(r => r.namespace === 'billing-test')!;
    account.value.used = 1999;
    const result = await Promise.allSettled([f.billing.consume('alice'), f.billing.consume('alice')]);
    assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal((await f.summary('alice')).used, 2000);
    assert.equal((await f.summary('bob')).used, 0);
    f.db.rows.get(account.namespace + ':' + account.key)!.value.month = '2020-01';
    await f.billing.consume('alice');
    assert.equal((await f.summary('alice')).used, 1);
    assert.equal(f.posts(), 0);
    assert.throws(() => new Billing({ ...f.env, VERCEL_ENV: 'production' }), /environment/);
    await assert.rejects(new Billing({}).operate('alice', pro), /unavailable/);
});

test('Regional price choices are enforced by the server', async () => {
    const f = fixture();
    const billing = new Billing({ ...f.env, VERCEL: '1' });
    const offers = billing.offers({ headers: { 'x-vercel-ip-country': 'IN' } });
    assert.deepEqual(offers.map(p => p.code), ['INR_Team_yearly']);
    await assert.rejects(f.billing.operate('owner', pro, offers), /region/);
    assert.equal(f.posts(), 0);
});
