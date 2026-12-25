import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveVaultPaths } from '../config.js';
import type { SyncCursor } from '../types.js';
import { atomicWriteFile } from '../vault/paths.js';

interface CursorFileEnvelope {
  version: number;
  cursors: Record<string, SyncCursor>;
}

const CURSOR_STORE_VERSION = 1;

/**
 * Persistent store for per-connector incremental sync cursors.
 * Backed atomically by `<vault>/.memloom/cursors.json`.
 */
export class CursorStore {
  readonly filePath: string;

  constructor(
    vaultPathOrFile: string,
    options?: { isDirectFilePath?: boolean }
  ) {
    this.filePath = options?.isDirectFilePath
      ? path.resolve(vaultPathOrFile)
      : resolveVaultPaths(vaultPathOrFile).cursorsFile;
  }

  async loadAll(): Promise<Record<string, SyncCursor>> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        // Recover gracefully from truncated/corrupted cursor file so ingestion self-heals on next write
        return {};
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }
      const record = parsed as Record<string, unknown>;
      const sourceMap =
        record.cursors &&
        typeof record.cursors === 'object' &&
        !Array.isArray(record.cursors)
          ? (record.cursors as Record<string, unknown>)
          : record;

      const result: Record<string, SyncCursor> = {};
      for (const [key, value] of Object.entries(sourceMap)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          continue;
        }
        const entry = value as Record<string, unknown>;
        if (typeof entry.lastSyncedAt !== 'string') {
          continue;
        }
        result[key] = {
          connector:
            typeof entry.connector === 'string' && entry.connector.trim()
              ? entry.connector.trim()
              : key,
          lastSyncedAt: entry.lastSyncedAt,
          ...(typeof entry.cursor === 'string' ? { cursor: entry.cursor } : {}),
          ...(typeof entry.itemCount === 'number'
            ? { itemCount: entry.itemCount }
            : {}),
          ...(entry.metadata &&
          typeof entry.metadata === 'object' &&
          !Array.isArray(entry.metadata)
            ? { metadata: entry.metadata as Record<string, unknown> }
            : {}),
        };
      }
      return result;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {};
      }
      throw new Error(
        `Failed to load connector cursors from ${this.filePath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  async get(connectorName: string): Promise<SyncCursor | undefined> {
    const all = await this.loadAll();
    return all[connectorName];
  }

  async set(cursor: SyncCursor): Promise<void> {
    const all = await this.loadAll();
    all[cursor.connector] = {
      ...cursor,
      lastSyncedAt: cursor.lastSyncedAt || new Date().toISOString(),
    };
    await this.saveAll(all);
  }

  async delete(connectorName: string): Promise<boolean> {
    const all = await this.loadAll();
    if (!(connectorName in all)) {
      return false;
    }
    delete all[connectorName];
    await this.saveAll(all);
    return true;
  }

  async clear(): Promise<void> {
    await this.saveAll({});
  }

  private async saveAll(cursors: Record<string, SyncCursor>): Promise<void> {
    const envelope: CursorFileEnvelope = {
      version: CURSOR_STORE_VERSION,
      cursors,
    };
    await atomicWriteFile(
      this.filePath,
      `${JSON.stringify(envelope, null, 2)}\n`
    );
  }
}
