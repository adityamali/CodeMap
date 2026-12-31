const test = require('node:test');
const assert = require('node:assert/strict');
const provision = require('../../../scripts/razorpay.cjs');

test('Razorpay setup previews prices offline, checks mode, and reuses existing plans', async () => {
    const plans = [];
    const request = async (input, options) => {
        assert.equal(new URL(input).host, 'api.razorpay.com');
        if (options.method === 'GET') { return Response.json({ items: plans }); }
        const plan = { id: 'plan_' + (plans.length + 1), ...JSON.parse(options.body) };
        plans.push(plan);
        return Response.json(plan);
    };
    const env = { RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture' };
    const preview = await provision({}, [], request);
    assert.equal(preview.preview.length, 8);
    await assert.rejects(provision(env, ['--apply', '--live'], request));
    assert.equal(plans.length, 0);
    const first = await provision(env, ['--apply'], request);
    assert.equal(plans.length, 8);
    assert.deepEqual(await provision(env, ['--apply'], request), first);
    assert.equal(plans.length, 8);
    assert.equal(JSON.parse(first.RAZORPAY_PLANS).INR_Team_yearly, 'plan_8');
});
