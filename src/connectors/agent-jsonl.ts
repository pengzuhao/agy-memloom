import { promises as fs } from 'node:fs';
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
  parseJsonChatConversation,
  parseJsonlConversation,
  parseMarkdownConversation,
  type ParsedConversation,
} from './transcript-parser.js';

export interface AgentJsonlConnectorConfig {
  /** Default roots to scan when no path is supplied (defaults to `~/.claude/projects`). */
  defaultPaths?: string[];
  /** Maximum characters kept per conversation turn (default 3500). */
  maxTurnChars?: number;
}

/**
 * Generic AI Agent session connector supporting:
 * - Claude Code JSONL (`~/.claude/projects/**\/*.jsonl`)
 * - Cursor exported chats (`.md` or `.json`)
 * - Standard `{ role, content }` JSONL transcripts
 *
 * Redacts secrets and strips raw tool/base64 dumps before returning documents.
 */
export class AgentJsonlConnector implements Connector {
  readonly name = 'agent-jsonl';
  readonly description =
    'Imports AI agent conversation logs from Claude Code JSONL, Cursor exports, and standard {role, content} JSONL/Markdown transcripts.';

  private readonly defaultPaths: string[];
  private readonly maxTurnChars: number;

  constructor(config?: AgentJsonlConnectorConfig) {
    this.defaultPaths = config?.defaultPaths ?? [
      path.join(os.homedir(), '.claude', 'projects'),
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
    const prevFiles = getCursorFileMap(options?.cursor);
    const nextFiles: Record<string, FileWatermark> = { ...prevFiles };
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit;
    const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_TEXT_FILE_MAX_BYTES);

    const discoveredSet = new Set<string>();
    for (const root of inputPaths) {
      const files = await collectMatchingFiles(root, {
        extensions: ['.jsonl', '.md', '.markdown', '.json'],
      });
      for (const f of files) {
        discoveredSet.add(f);
      }
    }

    const candidateFiles = Array.from(discoveredSet).sort();
    const documents: RawDocument[] = [];

    for (const filePath of candidateFiles) {
      if (limit !== undefined && documents.length >= limit) {
        break;
      }

      let stat;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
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

      const ext = path.extname(filePath).toLowerCase();
      let parsed: ParsedConversation;
      let format: string;

      if (ext === '.jsonl') {
        parsed = parseJsonlConversation(rawText, {
          maxTurnChars: this.maxTurnChars,
        });
        format = detectJsonlFlavor(rawText, filePath);
      } else if (ext === '.json') {
        parsed = parseJsonChatConversation(rawText, {
          maxTurnChars: this.maxTurnChars,
        });
        format = 'json-chat';
      } else {
        parsed = parseMarkdownConversation(rawText, {
          maxTurnChars: this.maxTurnChars,
        });
        format = 'markdown-chat';
      }

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash,
      };

      if (parsed.turns.length === 0) {
        continue;
      }

      const stem = path.basename(filePath, ext);
      const sessionId = parsed.sessionId ?? `${path.basename(path.dirname(filePath))}/${stem}`;
      const title = deriveConversationTitle(parsed, `Agent Session ${stem}`);
      const transcriptBody = formatTurnsAsTranscript(parsed.turns);

      const tags = ['agent-session'];
      if (format === 'claude-code') tags.push('claude-code');
      else if (format === 'markdown-chat') tags.push('cursor-export');

      documents.push({
        externalId: `agent-jsonl:${sessionId}`,
        connector: this.name,
        title,
        content: transcriptBody,
        path: filePath,
        scope: options?.scope ?? inferProjectScope(parsed.cwd),
        tags,
        createdAt: parsed.startedAt ?? stat.birthtime.toISOString(),
        updatedAt: parsed.endedAt ?? stat.mtime.toISOString(),
        contentHash,
        metadata: {
          sourceKind: 'conversation',
          format,
          sessionId,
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
        files: nextFiles,
      },
    };

    return { documents, nextCursor };
  }
}

function detectJsonlFlavor(rawText: string, filePath: string): string {
  if (
    filePath.includes(`${path.sep}.claude${path.sep}`) ||
    rawText.includes('"sessionId"')
  ) {
    return 'claude-code';
  }
  return 'generic-jsonl';
}

function inferProjectScope(cwd?: string): string | undefined {
  if (!cwd?.trim()) return undefined;
  const projectName = path.basename(cwd.trim()).toLowerCase();
  if (!projectName || projectName === '.' || projectName === '/') {
    return undefined;
  }
  return `project:${projectName.replace(/[^a-z0-9._-]+/g, '-')}`;
}
