import type { MemoryRecord } from './Memory';
import type { ReceiptUnit } from './Sessions';

interface RecordSet<T> {
    get(key: string): Promise<T | undefined>;
    update(key: string, change: (current: T | undefined) => T): Promise<T>;
    entries(): Promise<Array<[string, T]>>;
    prune(): Promise<void>;
}
export interface SharedState {
    owner: string;
    memory: RecordSet<MemoryRecord>;
    sessions: RecordSet<{ agent: string; owner: string; expires: number; retired?: boolean; receipts: string[] }>;
    receipts: RecordSet<{ units: ReceiptUnit[]; invalidated: string[]; acknowledged?: number; expires: number }>;
}
