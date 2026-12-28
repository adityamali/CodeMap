import type { SharedState } from '../context/SharedState';
import { Records } from './Records';

export function sharedState(workspace: string, owner: string, env: NodeJS.ProcessEnv, request = fetch): SharedState | undefined {
    if (!env.SUPABASE_URL) { return; }
    return { owner, memory: new Records('memory:' + workspace, env, request),
        sessions: new Records('conversations:' + workspace, env, request),
        receipts: new Records('receipts:' + workspace, env, request) };
}
