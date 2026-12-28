import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Records } from './Records';

interface Event { action: string; actor: string; resource: string; at: number; recordedAt?: string }
export class AccessLog {
    private audit: Records<Event>;
    private counters: Records<{ window: number; used: number }>;
    private budget: number;
    constructor(private env: NodeJS.ProcessEnv, request = fetch) {
        this.budget = z.coerce.number().int().min(1).max(60000).parse(env.CODEMAP_REQUESTS_PER_MINUTE ?? 600);
        this.audit = new Records('audit', env, request);
        this.counters = new Records('workspace-budgets', env, request);
    }
    async record(resource: string, action: string, actor: string) {
        if (!this.audit.remote) { return; }
        const saved = await this.audit.insert(randomUUID(), { resource, action, actor, at: Date.now() });
        if (this.env.CODEMAP_ORGANIZATION && !saved.recordedAt) { throw new Error('Audit migration required'); }
    }
    async admit(resource: string, action: string, actor: string) {
        if (!this.audit.remote) { return true; }
        const window = Math.floor(Date.now() / 60000);
        const value = await this.counters.update(resource, current => ({
            window, used: current?.window === window ? current.used + 1 : 1
        }));
        if (value.used > this.budget) { return false; }
        await this.record(resource, action, actor);
        return true;
    }
}
