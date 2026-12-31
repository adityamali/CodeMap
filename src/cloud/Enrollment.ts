import type { Billing } from './Billing';
import { Records } from './Records';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, publish, readJson, storageDirectory } from '../context/Store';
import { GitHubApp, GitHubRepository, githubRepositorySchema, type Repository } from './github';
import { RepositorySnapshots } from './RepositorySnapshots';

const workspaceId = (repo: Repository) => `gh-${repo.installationId}-${repo.repositoryId}`;
const recordPattern = /^gh-\d+-\d+\.json$/;

export class Enrollment {
    readonly projects = new Map<string, { repo: Repository; repository: GitHubRepository }>();
    private readonly access = new Map<string, number>();
    private pending = 0;
    private changes = Promise.resolve();
    private remote?: Records<Repository>;

    private serialize<T>(operation: () => Promise<T>) {
        const result = this.changes.then(operation);
        this.changes = result.then(() => {}, () => {});
        return result;
    }

    private constructor(readonly app: GitHubApp, private readonly directory: string, private readonly snapshots?: RepositorySnapshots, private readonly env?: NodeJS.ProcessEnv) {}

    static async open(app: GitHubApp, stateRoot: string, env?: NodeJS.ProcessEnv): Promise<Enrollment> {
        const directory = await storageDirectory(stateRoot, 'github-enrollment');
        const store = new Enrollment(app, directory, env?.SUPABASE_URL ? new RepositorySnapshots(env) : undefined, env);
        if (env?.SUPABASE_URL) {
            store.remote = new Records<Repository>('repositories', env);
            await store.refresh(); return store;
        }
        for (const file of await fs.readdir(directory)) {
            if (/^gh-\d+-\d+\.removing$/.test(file)) {
                await store.purge(file.split('.')[0]);
                continue;
            }
            if (!recordPattern.test(file)) { continue; }
            const repo = githubRepositorySchema.parse(await readJson(path.join(directory, file)));
            if (file !== `${workspaceId(repo)}.json`) { throw new Error('Stored workspace does not match its repository'); }
            await store.add(repo);
        }
        return store;
    }

    async refresh() {
        if (!this.remote) { return; }
        const rows = await this.remote.entries();
        const active = new Set(rows.map(([id]) => id));
        for (const [id, project] of this.projects) {
            if (!active.has(id)) { project.repository.retire(); this.projects.delete(id); }
        }
        for (const [, value] of rows) { await this.add(githubRepositorySchema.parse(value)); }
    }

    private async add(repo: Repository): Promise<string> {
        const id = workspaceId(repo);
        if (this.projects.has(id)) { return id; }
        const state = await storageDirectory(this.directory, id);
        if (!this.projects.has(id)) { this.projects.set(id, { repo, repository: new GitHubRepository(this.app, repo, state, this.snapshots) }); }
        return id;
    }

    private async purge(id: string) {
        if (!recordPattern.test(id + '.json')) { throw new Error('Invalid workspace'); }
        const parent = await storageDirectory(this.directory);
        await fs.rm(path.join(parent, id), { recursive: true, force: true });
        await fs.unlink(path.join(this.directory, id + '.removing'));
    }

    async isAdmin(id: string, token: string) {
        const project = this.projects.get(id);
        if (!project) { return false; }
        const repo = await this.app.accessibleRepository(project.repo.installationId, project.repo.repositoryId, token, true);
        return !!repo && workspaceId(repo) === id && this.projects.get(id) === project;
    }

    async disconnect(id: string, token: string) {
        const project = this.projects.get(id);
        if (!project || !await this.isAdmin(id, token)) {
            return 'denied';
        }
        return this.serialize(async () => {
            if (this.projects.get(id) !== project || !project.repository.retire()) { return 'busy'; }
            try {
                if (this.remote) { await this.remote.delete(id); }
                else { await fs.rename(path.join(this.directory, id + '.json'), path.join(this.directory, id + '.removing')); }
            } catch (error) { project.repository.restore(); throw error; }
            this.projects.delete(id);
            await project.repository.removeSnapshot();
            if (this.remote) {
                await new Records('workflows', this.env).delete(id);
                await Promise.all(['memory', 'conversations', 'receipts'].map(scope =>
                    new Records(scope + ':' + id, this.env).clearWorkspaceData()));
            }
            for (const key of this.access.keys()) { if (key.startsWith(id + ':')) { this.access.delete(key); } }
            if (this.remote) { await fs.rm(path.join(this.directory, id), { recursive: true, force: true }); }
            else { await this.purge(id); }
            await this.billing?.release(id);
            return 'removed';
        });
    }

    private async reconcile(id: string, repo: Repository) {
        const project = this.projects.get(id);
        if (!project || workspaceId(repo) !== id || project.repo.repository === repo.repository) { return; }
        if (this.remote) { await this.remote.set(id, repo); project.repo.repository = repo.repository; return; }
        const temporary = path.join(this.directory, randomUUID() + '.tmp');
        try {
            await publish(temporary, repo);
            await fs.rename(temporary, path.join(this.directory, id + '.json'));
            project.repo.repository = repo.repository;
        } finally { await fs.rm(temporary, { force: true }); }
    }

    async dashboard(token: string) {
        const groups = new Map<number, Set<number>>();
        for (const { repo } of this.projects.values()) {
            const group = groups.get(repo.installationId) ?? new Set<number>();
            group.add(repo.repositoryId);
            groups.set(repo.installationId, group);
        }
        const repositories: Array<ReturnType<GitHubRepository['status']> & { id: string; admin: boolean }> = [];
        let partial = false;
        const pending = groups.entries();
        const worker = async () => {
            for (const [installation, ids] of pending) {
                try {
                    for await (const { repo, admin } of this.app.readable(installation, token)) {
                        if (!ids.delete(repo.repositoryId)) { continue; }
                        const id = workspaceId(repo);
                        await this.serialize(() => this.reconcile(id, repo));
                        const project = this.projects.get(id);
                        if (project) {
                            this.remember(id, token);
                            repositories.push({ id, admin, ...await project.repository.describe() });
                        }
                        if (!ids.size) { break; }
                    }
                } catch { partial = true; }
            }
        };
        await Promise.all([worker(), worker(), worker()]);
        return { repositories: repositories.sort((a, b) => a.repository.localeCompare(b.repository)), partial };
    }

    private remember(id: string, token: string): void {
        if (this.access.size >= 1000) { this.access.delete(this.access.keys().next().value!); }
        this.access.set(`${id}:${digest(token)}`, Date.now() + 30_000);
    }

    async authorize(id: string, token: string): Promise<boolean> {
        const project = this.projects.get(id);
        if (!project) { return false; }
        const key = `${id}:${digest(token)}`;
        if ((this.access.get(key) ?? 0) > Date.now()) { return true; }
        this.access.delete(key);
        const found = await this.app.accessibleRepository(project.repo.installationId, project.repo.repositoryId, token);
        if (found?.repositoryId !== project.repo.repositoryId) { return false; }
        await this.serialize(() => this.reconcile(id, found));
        if (this.projects.get(id) !== project) { return false; }
        this.remember(id, token);
        return true;
    }

    billing?: Billing;
    async billingActor(token: string) {
        const user = await this.app.user(token);
        if (!user.id) { throw new Error('GitHub identity required'); }
        return 'github:' + user.id;
    }

    async enroll(installationId: number, name: string | number, token: string, account?: string): Promise<{ id: string; repository: string } | undefined> {
        if (this.pending >= 4) { throw new Error('GitHub enrollment is busy'); }
        this.pending++;
        try {
            const repo = await this.app.accessibleRepository(installationId, name, token);
            if (!repo) { return; }
            const id = workspaceId(repo);
            return await this.serialize(async () => {
                if (!this.projects.has(id)) {
                    if (!this.billing && this.projects.size >= 100) { throw new Error('The repository limit has been reached'); }
                    const removing = await fs.readdir(this.directory);
                    if (removing.includes(id + '.removing')) { throw new Error('Workspace cleanup pending'); }
                    if (this.billing) { await this.billing.reserve(account ?? await this.billingActor(token), id); }
                    if (this.remote) { await this.remote.set(id, repo); }
                    else { await publish(path.join(this.directory, id + '.json'), repo); }
                    await this.add(repo);
                } else { await this.reconcile(id, repo); }
                this.remember(id, token);
                return { id, repository: repo.repository };
            });
        } finally { this.pending--; }
    }
}
