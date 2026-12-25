import { promises as fs, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  Connector,
  ConnectorSyncOptions,
  RawDocument,
  SyncCursor,
} from '../types.js';
import {
  DEFAULT_TEXT_FILE_MAX_BYTES,
  collectMatchingFiles,
  getCursorFileMap,
  parseTimestampMs,
  resolveInputPaths,
  sha256,
  type FileWatermark,
} from './fs-utils.js';
import {
  deriveConversationTitle,
  formatTurnsAsTranscript,
  parseJsonlConversation,
} from './transcript-parser.js';

/** Increment whenever transcript parsing improves so stale 0-turn watermarks re-scan automatically. */
export const ANTIGRAVITY_PARSER_VERSION = 2;

export const DEFAULT_ANTIGRAVITY_LIMIT = 50;

export interface AntigravityConnectorConfig {
  /** Override default `~/.gemini/antigravity/brain` directory. */
  defaultPaths?: string[];
  /** Maximum characters kept per conversation turn (default 3500). */
  maxTurnChars?: number;
}

/**
 * Priority 1 Agent Conversation Connector for Antigravity (`transcript.jsonl`).
 *
 * Scans `~/.gemini/antigravity/brain/*\/.system_generated/logs/transcript.jsonl`
 * (or any user-specified directory/file), sorts newest sessions first, parses both
 * real Antigravity (`USER_INPUT`/`PLANNER_RESPONSE`) and standard `{role, content}`
 * lines, skips `GENERIC` tool dumps & malformed lines, redacts secrets BEFORE storage,
 * and tracks versioned file watermarks for incremental sync.
 */
export class AntigravityConnector implements Connector {
  readonly name = 'antigravity';
  readonly description =
    'Scans Antigravity conversation transcripts (transcript.jsonl), extracts user/assistant turns, and redacts secrets.';

  private readonly defaultPaths: string[];
  private readonly maxTurnChars: number;

  constructor(config?: AntigravityConnectorConfig) {
    this.defaultPaths = config?.defaultPaths ?? [
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    this.maxTurnChars = config?.maxTurnChars ?? 3500;
  }

  validateConfig(config: Record<string, unknown>): boolean {
    if (config.path !== undefined && typeof config.path !== 'string') {
      return false;
    }
    if (
      config.paths !== undefined &&
      (!Array.isArray(config.paths) ||
        config.paths.some((p) => typeof p !== 'string'))
    ) {
      return false;
    }
    return true;
  }

  async fetch(
    options?: ConnectorSyncOptions
  ): Promise<{ documents: RawDocument[]; nextCursor?: SyncCursor }> {
    const inputPaths = resolveInputPaths(options, this.defaultPaths);
    const cursorVersion = options?.cursor?.metadata?.parserVersion;
    // Automatically ignore stale v1 watermarks so previously-0-turn transcripts re-scan cleanly
    const prevFiles =
      cursorVersion === ANTIGRAVITY_PARSER_VERSION
        ? getCursorFileMap(options?.cursor)
        : {};
    const nextFiles: Record<string, FileWatermark> = { ...prevFiles };
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit ?? DEFAULT_ANTIGRAVITY_LIMIT;
    const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_TEXT_FILE_MAX_BYTES);

    const discoveredSet = new Set<string>();
    for (const root of inputPaths) {
      const files = await collectMatchingFiles(root, {
        extensions: ['.jsonl'],
        includeHiddenDirs: true,
      });
      for (const f of files) {
        discoveredSet.add(f);
      }
    }

    // Prefer compact `transcript.jsonl` over `transcript_full.jsonl` in the same folder,
    // and skip rotated chunk duplicates under `.system_generated/logs/chunks/`.
    const filteredPaths = Array.from(discoveredSet).filter((filePath) => {
      const normalizedPosix = filePath.split(path.sep).join('/').toLowerCase();
      if (normalizedPosix.includes('/.system_generated/logs/chunks/')) {
        return false;
      }
      const base = path.basename(filePath).toLowerCase();
      if (base === 'transcript_full.jsonl') {
        const siblingCompact = path.join(
          path.dirname(filePath),
          'transcript.jsonl'
        );
        if (discoveredSet.has(siblingCompact)) {
          return false;
        }
      }
      return true;
    });

    // Stat all candidates and sort newest sessions first (mtimeMs descending)
    const stattedFiles: Array<{ filePath: string; stat: Stats }> = [];
    for (const filePath of filteredPaths) {
      const stat = await fs.stat(filePath).catch(() => null);
      if (stat && stat.isFile()) {
        stattedFiles.push({ filePath, stat });
      }
    }
    stattedFiles.sort(
      (a, b) =>
        b.stat.mtimeMs - a.stat.mtimeMs || a.filePath.localeCompare(b.filePath)
    );

    const documents: RawDocument[] = [];

    for (const { filePath, stat } of stattedFiles) {
      if (limit > 0 && documents.length >= limit) {
        break;
      }

      if (sinceMs !== undefined && stat.mtimeMs < sinceMs) {
        continue;
      }

      if (stat.size > maxBytes) {
        continue;
      }

      const prev = prevFiles[filePath];
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
        continue;
      }

      const rawText = await fs.readFile(filePath, 'utf8');
      const contentHash = sha256(rawText);

      if (prev && prev.contentHash === contentHash) {
        nextFiles[filePath] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          contentHash,
        };
        continue;
      }

      const parsed = parseJsonlConversation(rawText, {
        maxTurnChars: this.maxTurnChars,
      });

      if (parsed.turns.length === 0) {
        // Only record watermark if the file is genuinely empty; avoid locking out
        // non-empty transcripts whose format wasn't recognized or only had tool calls so far
        if (rawText.trim().length === 0) {
          nextFiles[filePath] = {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            contentHash,
          };
        }
        continue;
      }

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash,
      };

      const conversationId = extractConversationId(filePath, parsed.sessionId);
      const title = deriveConversationTitle(
        parsed,
        `Antigravity Session ${conversationId}`
      );
      const transcriptBody = formatTurnsAsTranscript(parsed.turns);

      documents.push({
        externalId: `antigravity:${conversationId}`,
        connector: this.name,
        title,
        content: transcriptBody,
        path: filePath,
        scope: options?.scope ?? inferScopeFromCwd(parsed.cwd),
        tags: ['antigravity', 'agent-session'],
        createdAt: parsed.startedAt ?? stat.birthtime.toISOString(),
        updatedAt: parsed.endedAt ?? stat.mtime.toISOString(),
        contentHash,
        metadata: {
          sourceKind: 'conversation',
          format: 'antigravity-jsonl',
          conversationId,
          turnCount: parsed.turns.length,
          malformedLines: parsed.malformedLines,
          skippedToolItems: parsed.skippedToolItems,
          redactedCount: parsed.redactedCount,
        },
      });
    }

    const now = new Date().toISOString();
    const nextCursor: SyncCursor = {
      connector: this.name,
      cursor: now,
      lastSyncedAt: now,
      itemCount: Object.keys(nextFiles).length,
      metadata: {
        parserVersion: ANTIGRAVITY_PARSER_VERSION,
        files: nextFiles,
      },
    };

    return { documents, nextCursor };
  }
}

function extractConversationId(
  filePath: string,
  explicitSessionId?: string
): string {
  if (explicitSessionId?.trim()) {
    return explicitSessionId.trim();
  }
  const parts = filePath.split(path.sep).filter(Boolean);
  const sysGenIdx = parts.lastIndexOf('.system_generated');
  if (sysGenIdx > 0) {
    return parts[sysGenIdx - 1];
  }
  const parentDir = path.basename(path.dirname(filePath));
  const stem = path.basename(filePath, path.extname(filePath));
  if (stem === 'transcript' && parentDir) {
    return parentDir;
  }
  return `${parentDir}-${stem}`;
}

function inferScopeFromCwd(cwd?: string): string | undefined {
  if (!cwd?.trim()) return undefined;
  const projectName = path.basename(cwd.trim()).toLowerCase();
  if (!projectName || projectName === '.' || projectName === '/') {
    return undefined;
  }
  return `project:${projectName.replace(/[^a-z0-9._-]+/g, '-')}`;
}
