import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { Records } from './Records';
import { reply } from './http';
import { configuredPlans, limits, matchesPlan, prices, regionalPrices } from './Pricing';
import type { NetGarageAuth } from './NetGarageAuth';

type Subscription = {
    attempt: string; code: string; plan: string; seats: number; status: string;
    id?: string; expiresAt?: number; end?: number; checked?: number; cancelling?: boolean;
};
type Account = {
    subscription?: Subscription;
    members?: string[];
    sponsor?: string;
    invitation?: { hash: string; expiresAt: number };
    projects?: string[];
    month?: string; used?: number;
};
const payment = z.object({
    id: z.string().regex(/^sub_[A-Za-z0-9]+$/), plan_id: z.string(), quantity: z.number().int(),
    status: z.enum(['created', 'authenticated', 'active', 'pending', 'halted', 'cancelled', 'completed', 'expired', 'paused']),
    notes: z.object({ codemap_account: z.string(), codemap_attempt: z.string() }),
    current_end: z.number().nullable().optional(), paid_count: z.number().int(),
    short_url: z.string().nullable().optional()
});
const operations = z.discriminatedUnion('action', [
    z.object({ action: z.literal('checkout'), code: z.string(), seats: z.number().int().min(1).max(100) }).strict(),
    z.object({ action: z.literal('cancel'), subscription: z.string() }).strict(),
    z.object({ action: z.literal('refresh') }).strict(),
    z.object({ action: z.literal('invite') }).strict(),
    z.object({ action: z.literal('join'), invite: z.string().regex(/^[a-f0-9]{64}\.[a-f0-9-]{36}$/) }).strict(),
    z.object({ action: z.literal('remove'), member: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    z.object({ action: z.literal('leave') }).strict()
]);
type Operation = z.infer<typeof operations>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const terminal = (s?: Subscription) => !s || ['cancelled','completed','expired'].includes(s.status);
const month = () => new Date().toISOString().slice(0, 7);
const ownerKey = (account: string) => hash('codemap-billing:' + account);
function access(row: Account, personalWorkspaces = false) {
    const sub = row.subscription;
    const price = sub && prices.find(p => p.code === sub.code);
    const paid = sub && sub.status === 'active' && (sub.end ?? 0) > Date.now();
    const tier = paid && price ? price.tier : 'Free';
    const seats = tier === 'Team' && sub ? sub.seats : 1;
    return { tier, seats, ...limits(tier, seats), used: row.month === month() ? row.used ?? 0 : 0, connected: row.projects?.filter(project => !personalWorkspaces || project.startsWith('ghp-')).length ?? 0 };
}
export class BillingError extends Error {
    constructor(message: string, readonly status = 409) { super(message); }
}
async function body(request: IncomingMessage, max: number) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const part of request) {
        const chunk = Buffer.from(part);
        if ((size += chunk.length) > max) { throw new BillingError('Request too large', 413); }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

export class Billing {
    private readonly accounts: Records<Account>;
    private readonly projects: Records<{ owner: string }>;
    private readonly events: Records<{ expires: number }>;
    private readonly plans: Record<string, string>;
    readonly enabled: boolean;
    constructor(private env: NodeJS.ProcessEnv, private request = fetch, private personalWorkspaces = false) {
        this.plans = configuredPlans(env);
        this.enabled = !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET && Object.keys(this.plans).length);
        const mode = env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'live' : 'test';
        if (this.enabled && (!env.SUPABASE_URL || !/^rzp_(test|live)_[a-zA-Z0-9]+$/.test(env.RAZORPAY_KEY_ID!) ||
            (env.VERCEL_ENV === 'production' && mode !== 'live') || (env.VERCEL_ENV === 'preview' && mode === 'live'))) {
            throw new Error('Razorpay requires shared storage and a key for the correct environment');
        }
        this.accounts = new Records('billing-' + mode, env, request);
        this.events = new Records('billing-events-' + mode, env, request);
        this.projects = new Records('billing-projects-' + mode, env, request);
    }
    private async api(path: string, data?: object) {
        const auth = Buffer.from(this.env.RAZORPAY_KEY_ID + ':' + this.env.RAZORPAY_KEY_SECRET).toString('base64');
        const result = await this.request('https://api.razorpay.com/v1/' + path, {
            method: data ? 'POST' : 'GET', headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/json' },
            redirect: 'error', signal: AbortSignal.timeout(9000), body: data ? JSON.stringify(data) : undefined
        });
        if (path === 'subscriptions' && [400,401,403,422].includes(result.status)) {
            throw new BillingError('Razorpay declined the subscription request. Check your plan or contact support.', 422);
        }
        if (!result.ok) { throw new BillingError('Razorpay could not complete the request. Refresh payment status before retrying.', 502); }
        return result.json();
    }
    private async pool(id: string) {
        const self = await this.accounts.get(id) ?? {};
        if (self.sponsor && terminal(self.subscription)) {
            const team = await this.accounts.get(self.sponsor);
            if (team?.members?.includes(id) && access(team).tier === 'Team') { return { owner: self.sponsor, row: team }; }
        }
        return { owner: id, row: self };
    }
    offers(req: Pick<IncomingMessage, 'headers'>) {
        const country = this.env.VERCEL ? String(req.headers['x-vercel-ip-country'] || 'US') : undefined;
        return this.enabled ? regionalPrices(this.plans, country) : [];
    }
    async summary(account: string, offers = regionalPrices(this.plans)) {
        if (!this.enabled) { return { enabled: false as const }; }
        const id = ownerKey(account);
        const { owner, row } = await this.pool(id);
        const sub = row.subscription;
        const own = owner === id;
        return { enabled: true as const, ...access(row, this.personalWorkspaces), own, linked: !!row.sponsor, prices: offers,
            reset: month(), members: own ? row.members ?? [] : undefined,
            subscription: own && sub ? { id: sub.id, code: sub.code, status: sub.status, end: sub.end, expiresAt: sub.expiresAt,
                seats: sub.seats, cancelling: sub.cancelling, checked: sub.checked } : undefined };
    }

    // Only provider responses can change entitlement. A stale fetch cannot overwrite a later write.
    private async sync(id: string, expected: Subscription, raw: unknown, cancelling = false) {
        const parsed = payment.safeParse(raw);
        if (!parsed.success) { throw new BillingError('Unexpected Razorpay response. Refresh payment status.', 502); }
        const remote = parsed.data;
        if (remote.notes.codemap_account !== id || remote.notes.codemap_attempt !== expected.attempt ||
            (expected.id && remote.id !== expected.id) || remote.plan_id !== expected.plan || remote.quantity !== expected.seats) {
            throw new BillingError('Subscription details do not match the account.');
        }
        const result = await this.accounts.update(id, row => {
            const sub = row?.subscription;
            if (!sub || sub.attempt !== expected.attempt || terminal(sub) || sub.checked !== expected.checked) {
                throw new BillingError('Subscription changed. Refresh payment status.');
            }
            const status = remote.status === 'active' && !remote.paid_count ? 'authenticated' : remote.status;
            const next = { ...sub, id: remote.id, status, end: (remote.current_end ?? 0) * 1000,
                checked: Math.max(Date.now(), (sub.checked ?? 0) + 1), cancelling: cancelling || sub.cancelling };
            return { ...row, subscription: next, ...(terminal(next) ? { members: [], invitation: undefined } : {}) };
        });
        return result.subscription!;
    }
    private async checkout(id: string, action: Extract<Operation, {action:'checkout'}>) {
        const { code, seats } = action;
        const price = prices.find(p => p.code === code);
        const plan = this.plans[code];
        if (!price || !plan || (price.tier === 'Pro' && seats !== 1)) { throw new BillingError('Choose a valid plan and seat count.', 400); }
        const existing = (await this.accounts.get(id))?.subscription;
        let raw;
        let sub: Subscription;
        if (existing && !terminal(existing)) {
            if (existing.status !== 'created' || !existing.id || existing.code !== code || existing.seats !== seats) {
                throw new BillingError('A subscription or checkout already exists. Refresh its status first.');
            }
            sub = existing;
            raw = await this.api('subscriptions/' + existing.id);
        } else {
            if (!matchesPlan(await this.api('plans/' + plan), price)) { throw new BillingError('Plan price mismatch. Contact support.', 503); }
            const attempt = randomUUID();
            const expiresAt = Date.now() + 86400000;
            sub = { plan, attempt, code, seats, status: 'creating', expiresAt };
            await this.accounts.update(id, row => {
                if (!terminal(row?.subscription) || row?.sponsor) { throw new BillingError('A subscription or team membership already exists.'); }
                return { ...row, subscription: sub };
            });
            // Do not retry an ambiguous POST. A signed event can reconcile the attempt by its unique reference.
            try {
                raw = await this.api('subscriptions', { plan_id: plan, quantity: seats, total_count: price.period === 'monthly' ? 120 : 10,
                    expire_by: Math.floor(expiresAt / 1000), customer_notify: true,
                    notes: { codemap_account: id, codemap_attempt: attempt } });
            } catch (error) {
                if (error instanceof BillingError && error.status === 422) {
                    await this.accounts.update(id, row => row?.subscription?.attempt === attempt && !row.subscription.id ?
                        { ...row, subscription: undefined } : row ?? {});
                }
                throw error;
            }
        }
        const current = await this.sync(id, sub, raw);
        const entity = payment.parse(raw);
        if (current.status !== 'created' || !entity.short_url) { return {}; }
        const url = new URL(entity.short_url);
        if (url.origin !== 'https://rzp.io' || url.username || url.password) { throw new BillingError('Unexpected Razorpay checkout address.', 502); }
        return { url: url.href };
    }
    async operate(account: string, input: unknown, offers = regionalPrices(this.plans)) {
        if (!this.enabled) { throw new BillingError('Online billing is unavailable. Contact adityamali@netgarage.in.', 503); }
        const action = operations.parse(input);
        const id = ownerKey(account);
        if (action.action === 'checkout') {
            if (!offers.some(p => p.code === action.code)) { throw new BillingError('This plan is unavailable in your region.', 403); }
            return this.checkout(id, action);
        }
        if (action.action === 'join') {
            const [owner] = action.invite.split('.');
            if (owner === id) { throw new BillingError('Use a different account to join this team.'); }
            const invite = hash(action.invite);
            await this.accounts.update(id, row => {
                if (!terminal(row?.subscription) || row?.sponsor) { throw new BillingError('Leave your current plan first.'); }
                return { ...row, sponsor: owner };
            });
            try {
                await this.accounts.update(owner, row => {
                    if (!row || row.invitation?.hash !== invite || row.invitation.expiresAt <= Date.now() ||
                        access(row).seats <= 1 + (row.members?.length ?? 0)) { throw new BillingError('Invitation expired or no seats remain.'); }
                    return { ...row, invitation: undefined, members: [...(row.members ?? []), id] };
                });
            } catch (error) {
                await this.accounts.update(id, row => row?.sponsor === owner ? { ...row, sponsor: undefined } : row ?? {});
                throw error;
            }
        } else if (action.action === 'invite') {
            const invite = id + '.' + randomUUID();
            await this.accounts.update(id, row => {
                if (!row || access(row).seats <= 1 + (row.members?.length ?? 0)) { throw new BillingError('No available team seats.'); }
                return { ...row, invitation: { hash: hash(invite), expiresAt: Date.now() + 86400000 } };
            });
            return { invite };
        } else if (action.action === 'remove' || action.action === 'leave') {
            const owner = action.action === 'remove' ? id : (await this.accounts.get(id))?.sponsor;
            const member = action.action === 'remove' ? action.member : id;
            if (!owner) { throw new BillingError('No linked team.'); }
            await this.accounts.update(owner, row => {
                if (action.action === 'remove' && !row?.members?.includes(member)) { throw new BillingError('Unknown team member.'); }
                return { ...row, members: row?.members?.filter(value => value !== member) };
            });
            await this.accounts.update(member, row => row?.sponsor === owner ? { ...row, sponsor: undefined } : row ?? {});
        } else {
            const sub = (await this.accounts.get(id))?.subscription;
            // No checkout URL was issued to this user if creation failed before an ID was persisted.
            if (action.action === 'refresh' && sub?.status === 'creating' && !sub.id && sub.expiresAt && Date.now() > sub.expiresAt + 60000) {
                await this.accounts.update(id, row => row?.subscription?.attempt === sub.attempt && !row.subscription.id ?
                    { ...row, subscription: undefined } : row ?? {});
                return {};
            }
            if (!sub?.id || terminal(sub)) { throw new BillingError('No open subscription. If a payment is pending, contact support.'); }
            const cancel = action.action === 'cancel';
            if (cancel && (sub.id !== action.subscription || sub.cancelling)) { throw new BillingError('Check subscription status first.'); }
            const current = await this.api('subscriptions/' + sub.id);
            if (cancel && current.status !== sub.status) {
                await this.sync(id, sub, current);
                throw new BillingError('Subscription status changed. Refresh before confirming cancellation.');
            }
            const raw = cancel ? await this.api('subscriptions/' + sub.id + '/cancel', { cancel_at_cycle_end: sub.status === 'active' }) : current;
            await this.sync(id, sub, raw, cancel);
        }
        return {};
    }
    async webhook(bytes: Buffer, signature: string) {
        if (!this.enabled) { throw new BillingError('Billing unavailable', 503); }
        const expected = createHmac('sha256', this.env.RAZORPAY_WEBHOOK_SECRET!).update(bytes).digest();
        if (!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
            throw new BillingError('Invalid webhook signature', 401);
        }
        const event = JSON.parse(bytes.toString('utf8'));
        if (!String(event.event).startsWith('subscription.')) { return; }
        const remote = event.payload?.subscription?.entity;
        const id = remote?.notes?.codemap_account;
        if (!id || !/^[a-f0-9]{64}$/.test(id) || !/^sub_[A-Za-z0-9]+$/.test(remote.id)) { return; }
        const eventKey = createHash('sha256').update(bytes).digest('hex');
        if (await this.events.get(eventKey)) { return; }
        const sub = (await this.accounts.get(id))?.subscription;
        if (!sub || terminal(sub) || sub.attempt !== remote.notes.codemap_attempt || (sub.id && sub.id !== remote.id)) { return; }
        // A duplicated or delayed event cannot roll back the current subscription.
        await this.sync(id, sub, await this.api('subscriptions/' + remote.id));
        await this.events.set(eventKey, { expires: Date.now() + 7 * 86400000 });
    }

    async consume(account: string) {
        if (!this.enabled) { return; }
        const id = ownerKey(account);
        const { owner } = await this.pool(id);
        await this.accounts.update(owner, row => {
            const plan = access(row ?? {});
            if (owner !== id && (plan.tier !== 'Team' || !row?.members?.includes(id))) { throw new BillingError('Team membership changed. Retry.'); }
            if (plan.used >= plan.requests) { throw new BillingError('Monthly context limit reached. See Settings → Billing. Resets on the first day of the month (UTC).', 429); }
            return { ...row, month: month(), used: plan.used + 1 };
        });
    }
    async reserve(account: string, project: string) {
        if (!this.enabled) { return; }
        const id = ownerKey(account);
        const { owner } = await this.pool(id);
        await this.accounts.update(owner, row => {
            const plan = access(row ?? {}, this.personalWorkspaces);
            if (owner !== id && (plan.tier !== 'Team' || !row?.members?.includes(id))) { throw new BillingError('Team membership changed. Retry.'); }
            if (row?.projects?.includes(project)) { return row; }
            if (plan.connected >= plan.repositories) { throw new BillingError('Hosted repository limit reached. See Settings → Billing.', 403); }
            return { ...row, projects: [...(row?.projects ?? []), project] };
        });
        try {
            await this.projects.update(project, current => {
                if (current && current.owner !== owner) { throw new BillingError('Repository already connected. Refresh your dashboard.'); }
                return { owner };
            });
        } catch (error) {
            if (error instanceof BillingError) { await this.removeProject(owner, project); }
            throw error;
        }
    }
    private async removeProject(owner: string, project: string) {
        await this.accounts.update(owner, row => ({ ...row, projects: row?.projects?.filter(p => p !== project) }));
    }
    async release(project: string) {
        if (!this.enabled) { return; }
        const record = await this.projects.get(project);
        if (record) {
            await this.removeProject(record.owner, project);
            await this.projects.delete(project);
        }
    }
    async handle(req: IncomingMessage, res: ServerResponse, identity: NetGarageAuth, webhook: boolean) {
        res.setHeader('Cache-Control', 'private, no-store');
        try {
            if (webhook) {
                if (req.method !== 'POST') { return reply(res, 405, { error: 'POST required' }); }
                await this.webhook(await body(req, 256 * 1024), String(req.headers['x-razorpay-signature'] ?? ''));
                return reply(res, 200, { received: true });
            }
            if (req.headers.host !== identity.origin.host || req.headers['sec-fetch-site'] === 'cross-site' ||
                (req.method !== 'GET' && req.headers.origin !== identity.origin.origin)) {
                return reply(res, 403, { error: 'Use CodeMap settings to manage billing.' });
            }
            const account = await identity.account(req);
            if (!account) { return reply(res, 401, { error: 'Sign in to manage billing.' }); }
            if (req.method === 'GET') { return reply(res, 200, await this.summary(account, this.offers(req))); }
            if (req.method !== 'POST') { return reply(res, 405, { error: 'POST required' }); }
            if (req.headers['content-type']?.split(';')[0] !== 'application/json') { return reply(res, 415, { error: 'JSON required' }); }
            const data = JSON.parse((await body(req, 4096)).toString('utf8'));
            const result = await this.operate(account, data, this.offers(req));
            return reply(res, 200, { ...await this.summary(account, this.offers(req)), ...result });
        } catch (error) {
            if (error instanceof BillingError) { return reply(res, error.status, { error: error.message }); }
            if (error instanceof z.ZodError || error instanceof SyntaxError) { return reply(res, 400, { error: 'Invalid billing details.' }); }
            return reply(res, 503, { error: 'Billing verification unavailable. Refresh before retrying.' });
        }
    }
}
