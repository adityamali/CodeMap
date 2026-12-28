import { z } from 'zod';
import { Records } from './Records';

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const directorySchema = z.object({
    issuer: z.string().url(),
    teams: z.array(z.object({ name, installations: z.array(z.number().int().positive().safe()).min(1) }).strict()),
    members: z.array(z.object({ subject: z.string().min(1), generation: z.string().uuid(),
        role: z.enum(['viewer', 'developer', 'admin']), teams: z.array(name).min(1) }).strict())
}).strict().refine(value => new Set(value.members.map(m => m.subject)).size === value.members.length &&
    new Set(value.teams.map(t => t.name)).size === value.teams.length &&
    value.members.every(m => m.teams.every(team => value.teams.some(t => t.name === team))), 'Duplicate member or invalid team');

export class Membership {
    constructor(readonly generation: string, readonly role: 'viewer' | 'developer' | 'admin', private installations: Set<number>) {}
    allows(workspace: string) {
        const match = /^gh-(\d+)-\d+$/.exec(workspace);
        return !!match && this.installations.has(Number(match[1]));
    }
}

/** One dedicated deployment and database per organization. No client-selected tenant. */
export class Organization {
    private store: Records<unknown>;
    readonly id: string;
    constructor(env: NodeJS.ProcessEnv, readonly issuer: string, request = fetch) {
        this.id = name.parse(env.CODEMAP_ORGANIZATION);
        this.store = new Records('organization-directory', env, request);
        if (!this.store.remote) { throw new Error('Organization membership requires shared storage'); }
    }
    async member(subject: string) {
        const policy = directorySchema.parse(await this.store.get(this.id));
        if (policy.issuer !== this.issuer) { throw new Error('Directory issuer mismatch'); }
        const member = policy.members.find(item => item.subject === subject);
        if (!member) { return; }
        return new Membership(member.generation, member.role,
            new Set(policy.teams.filter(t => member.teams.includes(t.name)).flatMap(t => t.installations)));
    }
}
