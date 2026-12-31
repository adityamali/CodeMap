import { z } from 'zod';

// Amounts in each currency's minor units. Annual entries are the full yearly charge.
const rates = {
    USD: [900, 8400, 1500, 14400], INR: [49900, 499000, 99900, 999000],
    EUR: [900, 9000, 1500, 15000], GBP: [800, 8000, 1300, 13000],
    CAD: [1200, 12000, 2000, 20000], AUD: [1400, 14000, 2300, 23000],
    BRL: [2900, 29000, 5900, 59000]
};
export const prices = Object.entries(rates).flatMap(([currency, values]) =>
    values.map((amount, index) => {
        const tier = index < 2 ? 'Pro' : 'Team';
        const period = index % 2 ? 'yearly' : 'monthly';
        return { code: [currency, tier, period].join('_'), tier, currency, period, amount };
    }));
export type Price = typeof prices[number];
export const limits = (tier: string, seats = 1) => tier === 'Team' ?
    { repositories: 100, requests: 50000 * seats } : tier === 'Pro' ?
    { repositories: 25, requests: 25000 } : { repositories: 3, requests: 2000 };

export function configuredPlans(env: NodeJS.ProcessEnv) {
    const ids = z.record(z.string(), z.string().regex(/^plan_[a-zA-Z0-9]+$/)).parse(JSON.parse(env.RAZORPAY_PLANS || '{}'));
    const entries = Object.entries(ids);
    if (new Set(Object.values(ids)).size !== entries.length || entries.some(([code]) => !prices.some(p => p.code === code))) {
        throw new Error('Razorpay plan IDs must be distinct and match the CodeMap price list');
    }
    return ids;
}

export function matchesPlan(plan: unknown, price: Price) {
    return z.object({ period: z.literal(price.period), interval: z.literal(1),
        item: z.object({ amount: z.literal(price.amount), currency: z.literal(price.currency) }) }).safeParse(plan).success;
}

export function regionalPrices(ids: Record<string, string>, country?: string) {
    const available = prices.filter(price => ids[price.code]);
    if (!country) { return available; }
    const euro = 'AT BE BG HR CY EE FI FR DE GR IE IT LV LT LU MT NL PT SK SI ES'.split(' ');
    const currencies: Record<string, string> = { IN: 'INR', GB: 'GBP', CA: 'CAD', AU: 'AUD', BR: 'BRL' };
    const local = euro.includes(country) ? 'EUR' : currencies[country] ?? 'USD';
    const currency = available.some(p => p.currency === local) ? local : 'USD';
    return available.filter(p => p.currency === currency);
}
