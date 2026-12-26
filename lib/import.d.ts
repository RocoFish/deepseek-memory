import type { MemoryRuntime } from './runtime.ts';
export interface ImportResult {
    readonly imported: readonly string[];
    readonly skipped: readonly string[];
    readonly dir: string;
}
/**
 * Read and stage one export directory from the export root.
 */
export declare function importExportDirectory(runtime: MemoryRuntime, source: string, projectDir: string | undefined, now: number): Promise<ImportResult>;
