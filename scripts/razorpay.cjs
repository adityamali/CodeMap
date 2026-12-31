'use strict';

// npm run billing:plans -- --apply [--live] [--currencies=USD,INR]
// Read secrets from the environment only. Output contains non-secret plan IDs.
const { prices, matchesPlan } = require('../out/cloud/Pricing');
async function provision(env, args, request = fetch) {
    const key = env.RAZORPAY_KEY_ID;
    const secret = env.RAZORPAY_KEY_SECRET;
    const currencies = args.find(arg => arg.startsWith('--currencies='))?.slice(13).split(',') ?? ['USD','INR'];
    if (!currencies.every(c => prices.some(p => p.currency === c))) { throw new Error('Unsupported currency'); }
    const catalog = prices.filter(p => currencies.includes(p.currency));
    if (!args.includes('--apply')) { return { preview: catalog }; }
    const live = args.includes('--live');
    if (!key?.startsWith(live ? 'rzp_live_' : 'rzp_test_') || !secret) { throw new Error('Supply matching Razorpay credentials for the selected mode.'); }
    async function call(path, data) {
        const response = await request('https://api.razorpay.com/v1/plans' + path, {
            method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
            headers: { Authorization: 'Basic ' + Buffer.from(key + ':' + secret).toString('base64'), 'Content-Type': 'application/json' },
            body: data ? JSON.stringify(data) : undefined
        });
        if (!response.ok) { throw new Error('Razorpay plan request failed (HTTP ' + response.status + '). Check permissions and supported currencies.'); }
        return response.json();
    }
    const plans = [];
    for (;;) {
        const { items } = await call('?count=100&skip=' + plans.length);
        if (!Array.isArray(items)) { throw new Error('Unexpected plans response'); }
        plans.push(...items);
        if (items.length < 100) { break; }
    }
    const ids = {};
    for (const p of catalog) {
        const name = 'CodeMap ' + p.code;
        const existing = plans.find(plan => plan.item?.name === name && matchesPlan(plan, p));
        const plan = existing ?? await call('', { period: p.period, interval: 1,
            item: { name, amount: p.amount, currency: p.currency }, notes: { codemap_price: p.code } });
        if (!matchesPlan(plan, p) || !/^plan_[A-Za-z0-9]+$/.test(plan.id)) { throw new Error('Price verification failed for ' + p.code); }
        ids[p.code] = plan.id;
    }
    return { RAZORPAY_PLANS: JSON.stringify(ids) };
}
module.exports = provision;
if (require.main === module) {
    provision(process.env, process.argv.slice(2)).then(result => {
        if (result.preview) { console.table(result.preview); }
        else { console.log('RAZORPAY_PLANS=' + result.RAZORPAY_PLANS); }
    }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
