import { z } from 'zod';
import { memoryInputSchema } from '../context/Memory';
import type { ContextSnapshot } from '../context/ContextIndex';
import type { MemoryRecord } from '../context/Memory';

export const requestSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('state') }),
    z.object({ action: z.literal('open'), recent: z.string().max(2000).optional() }),
    z.object({ action: z.literal('refresh') }),
    z.object({ action: z.literal('resetSession') }),
    z.object({ action: z.literal('context'), query: z.string().max(1000), budget: z.number().int().min(200).max(8000), delta: z.boolean(), evidence: z.boolean(), ack: z.string().uuid().optional() }),
    z.object({ action: z.literal('source'), path: z.string().max(1000), start: z.number().int().positive() }),
    z.object({ action: z.literal('memoryPut'), input: memoryInputSchema, id: z.string().uuid().optional(), revision: z.number().int().positive().optional() }),
    z.object({ action: z.literal('memoryDelete'), id: z.string().uuid(), revision: z.number().int().positive() }),
    z.object({ action: z.literal('memoryList'), query: z.string().max(1000), offset: z.number().int().nonnegative().default(0) }),
    z.object({ action: z.literal('connections') }),
    z.object({ action: z.literal('testConnection') }),
    z.object({ action: z.literal('settings'), theme: z.enum(['dark', 'light', 'system']), ignores: z.string().max(100000).optional() }),
    z.object({ action: z.literal('export'), kind: z.enum(['graph', 'mermaid', 'context']) }),
    z.object({ action: z.literal('copy'), text: z.string().max(1000000) }),
    z.object({ action: z.literal('report'), import: z.boolean().optional() }),
    z.object({ action: z.literal('help') })
]);
export type DesktopRequest = z.infer<typeof requestSchema>;
export interface Preferences { theme: 'dark' | 'light' | 'system'; recent: string[]; bounds?: { width: number; height: number } }
export interface ProjectView { root: string; name: string; snapshot: ContextSnapshot; memories: Array<MemoryRecord & { freshness: 'current' | 'stale' }>;
    sessions: Array<{ id: string; agent: string; receipts: number; acknowledged: number; created: number; expired: boolean }>; ignores: string; watching: boolean }
export interface DesktopState { project: ProjectView | null; preferences: Preferences; platform: string; version: string }
export interface Change { kind: 'files' | 'memory'; root: string }
export interface ConnectionInfo { executable: string; args: string[]; env: Record<string, string>; json: string; codex: string; commands: Record<string, string>; instructions: string }
export interface BenchmarkReport { comparisons: Array<{ task: string; comparable: boolean; normalTokens: number; contextTokens: number; reductionPercent?: number | null }>; date?: string; agent?: string; model?: string; label?: string }
export interface DesktopBridge { request<T = unknown>(request: DesktopRequest): Promise<T>; onChange(listener: (change: Change) => void): () => void }
