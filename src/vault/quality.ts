import crypto from 'node:crypto';
import fs from 'node:fs';
import type { MemoryEntry, MemoryType } from '../types.js';

export interface RedactionResult {
  content: string;
  redactedCount: number;
}

export interface PostmortemQualityInput {
  title: string;
  content: string;
  anchors?: string[];
  type?: MemoryType;
}

export interface PostmortemQualityResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Predicate for Track 1 immutable-body memories (`postmortem`, `rule`, `verbatim: true`, or `pinned: true`).
 * Dream consolidation, date normalization, and destructive merge/replace MUST NOT mutate their bodies.
 */
export function isImmutableBodyMemory(
  entry: Pick<MemoryEntry, 'type' | 'verbatim' | 'pinned'>
): boolean {
  return (
    entry.verbatim === true ||
    entry.pinned === true ||
    entry.type === 'postmortem' ||
    entry.type === 'rule'
  );
}

/**
 * Compute a deterministic SHA-256 hex digest of a normalized Markdown body:
 * - Normalizes CRLF/CR to LF
 * - Trims trailing spaces/tabs per line
 * - Collapses redundant blank lines (3+ consecutive newlines -> 2)
 * - Trims leading/trailing whitespace
 */
export function computeNormalizedBodySha256(content: string): string {
  const normalized = (content ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

const PRIVATE_BLOCK_RE = /<private\b[^>]*>[\s\S]*?<\/private>/gi;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const KUBECONFIG_KEY_DATA_RE =
  /(\b(?:client-key-data|client-key|certificate-authority-data)\s*:\s*["']?)([A-Za-z0-9+/=]{32,})(["']?)/gi;

const SK_API_KEY_RE =
  /\bsk-(?:proj-|live-|test-|ant-[a-z0-9_-]*-)?[A-Za-z0-9_-]{16,}\b/g;

const GITHUB_TOKEN_RE =
  /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;

const ALIYUN_AK_RE = /\bLTAI[A-Za-z0-9]{12,28}\b/g;

const AWS_AK_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;

const BEARER_TOKEN_RE = /(\bBearer[ \t]+)([A-Za-z0-9._~+/=-]{16,})/gi;

const SECRET_ASSIGNMENT_RE =
  /(\b(?:access[_-]?key[_-]?(?:id|secret)|access[_-]?secret|secret[_-]?access[_-]?key|secret[_-]?key|api[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key|password|passwd)\s*[:=]\s*["']?)([^\s"'`<>#;,]{16,})(["']?)/gi;

const PLACEHOLDER_VALUE_RE =
  /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]+>|\[REDACTED[^\]]*\]|x{4,}|\*{4,}|your[-_].+|example[-_].+|changeme.*|placeholder.*|dummy.*|\/.*|\.\.?\/.*|~\/.*)$/i;

function isLikelyPlaceholderOrRef(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (trimmed.startsWith('--')) return true;
  // Pure ALL_CAPS_WITH_UNDERSCORES looks like an env var name, not a secret value
  if (/^[A-Z][A-Z0-9_]{3,}$/.test(trimmed)) return true;
  return false;
}

/**
 * Strip `<private>...</private>` blocks only, without altering other text.
 * Used when preserving verbatim read-only documents while still honoring `<private>` exclusions.
 */
export function stripPrivateBlocks(text: string): RedactionResult {
  if (!text) return { content: text, redactedCount: 0 };
  let redactedCount = 0;
  const stripped = text.replace(PRIVATE_BLOCK_RE, () => {
    redactedCount += 1;
    return '';
  });
  const cleaned =
    redactedCount > 0
      ? stripped.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '')
      : stripped;
  return { content: cleaned, redactedCount };
}

/**
 * Strip `<private>...</private>` blocks and redact common secret/credential patterns
 * (AK/SK, Bearer tokens, `sk-`, `ghp_`, `xoxb-`, PEM / kubeconfig private keys)
 * without breaking normal CLI flags (`--api-key`, `--token`) or env var names (`$OPENAI_API_KEY`).
 */
export function stripPrivateAndRedactSecrets(text: string): RedactionResult {
  if (!text) return { content: text, redactedCount: 0 };

  let redactedCount = 0;
  let out = text;

  const replaceCounted = (pattern: RegExp, replacement: string): void => {
    out = out.replace(pattern, () => {
      redactedCount += 1;
      return replacement;
    });
  };

  // 1. Strip <private>...</private> blocks
  out = out.replace(PRIVATE_BLOCK_RE, () => {
    redactedCount += 1;
    return '';
  });

  // 2. PEM private keys (SSH / TLS / kubeconfig)
  replaceCounted(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');

  // 3. Kubeconfig inline base64 key data (client-key-data, etc.)
  out = out.replace(
    KUBECONFIG_KEY_DATA_RE,
    (match, prefix: string, value: string, suffix: string) => {
      if (isLikelyPlaceholderOrRef(value)) return match;
      redactedCount += 1;
      return `${prefix}[REDACTED_PRIVATE_KEY]${suffix}`;
    }
  );

  // 4. Known prefixed provider tokens
  replaceCounted(SK_API_KEY_RE, '[REDACTED_API_KEY]');
  replaceCounted(GITHUB_TOKEN_RE, '[REDACTED_GH_TOKEN]');
  replaceCounted(SLACK_TOKEN_RE, '[REDACTED_SLACK_TOKEN]');
  replaceCounted(ALIYUN_AK_RE, '[REDACTED_AK]');
  replaceCounted(AWS_AK_RE, '[REDACTED_AK]');

  // 5. Bearer <token>
  out = out.replace(BEARER_TOKEN_RE, (match, prefix: string, token: string) => {
    if (isLikelyPlaceholderOrRef(token)) return match;
    redactedCount += 1;
    return `${prefix}[REDACTED_TOKEN]`;
  });

  // 6. Explicit AK/SK / secret key-value assignments
  out = out.replace(
    SECRET_ASSIGNMENT_RE,
    (match, prefix: string, value: string, suffix: string) => {
      if (isLikelyPlaceholderOrRef(value)) return match;
      redactedCount += 1;
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    }
  );

  if (redactedCount > 0) {
    out = out.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
  }

  return { content: out, redactedCount };
}

const SYMPTOM_CUE_RE =
  /(?:^|\n)#{1,4}\s*(?:症状|现象|故障现象|问题描述|报错|Trigger|Symptom|Issue|Incident)|(?:症状|现象|报错|异常|超时|失败|崩溃|触发|无法|oomkilled|crashloopbackoff|error|exception|timeout|failed|fails|broken|50[234]\b|499\b|econnrefused|econnreset|etimedout|enoent)/i;

const ROOT_CAUSE_CUE_RE =
  /(?:^|\n)#{1,4}\s*(?:根因|原因|原因分析|排查|Root\s*Cause|Cause|Analysis)|(?:根因|原因|由于|导致|因为|排查发现|定位到|未开启|缺少|配置错误|root\s*cause|caused\s+by|because|due\s+to|misconfigur)/i;

const FIX_CUE_RE =
  /(?:^|\n)#{1,4}\s*(?:处理|修复|解决|解决方案|处理步骤|方案|Fix|Resolution|Solution|Workaround|Mitigation)|(?:修复|解决|处理|改为|调整|升级|重启|开启|关闭|配置|执行|添加|回滚|patch|fix(?:ed)?|resolv(?:ed|e)|restart|upgrad|configur|enabl|disabl|set\s+[a-z0-9_.-]+=|workaround|mitigat)/i;

const VERIFICATION_CUE_RE =
  /(?:^|\n)#{1,4}\s*(?:验证|回归|验证结果|检查|确认|Verification|Verify|Validation|Proof|Result)|(?:验证|回归|恢复正常|确认|已恢复|通过|测试通过|观察|verif(?:y|ied)|confirm(?:ed)?|passed|healthy|recovered|curl\s+|kubectl\s+(?:get|describe|logs)|dig\s+)/i;

const TECHNICAL_TOKEN_RE =
  /`[^`\n]{2,}`|```[\s\S]*?```|\b(?:kubectl|helm|docker|crane|aliyun|tccli|vaultctl|ossutil|pg_dump|psql|redis-cli|nginx|systemctl|curl|dig|git|npm|pnpm|node|vitest|ssh|PRAGMA)\b|\b[A-Z][A-Z0-9_]{2,}(?:=[^\s]+)?\b|\b(?:ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|ECONN[A-Z]+|ETIMEDOUT|ENOENT|OOMKilled|CrashLoopBackOff|HTTP\s*[45]\d\d)\b|--[a-z0-9][a-z0-9-]{1,}|\\[a-zA-Z]{2,}|(?:^|[\s(])\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+/m;

const TRUNCATED_MARKER_RE = /<truncated\s+\d+\s+bytes?>/i;
const PLACEHOLDER_MARKER_RE = /\b(?:TODO|TBD|FIXME)\b|待补充|待完善/i;
const LOCAL_FILE_LINK_RE = /file:\/\/(\/[^\s)\]`"'<>]+)/gi;

/**
 * Find dead local `file:///` links whose target path does not exist on disk.
 * Gracefully skips paths if filesystem inspection throws an unexpected error (e.g. EACCES).
 */
export function findDeadLocalFileLinks(text: string): string[] {
  if (!text || !text.includes('file:///')) return [];
  const dead: string[] = [];
  const seen = new Set<string>();
  LOCAL_FILE_LINK_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = LOCAL_FILE_LINK_RE.exec(text)) !== null) {
    const rawPath = match[1];
    if (!rawPath) continue;
    // Strip URL fragment (#L10-L20) and query string
    const stripped = rawPath.split('#')[0]?.split('?')[0] ?? '';
    if (!stripped) continue;

    let decoded = stripped;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      decoded = stripped;
    }

    if (seen.has(decoded)) continue;
    seen.add(decoded);

    try {
      fs.lstatSync(decoded);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        dead.push(`file://${decoded}`);
      }
      // Gracefully ignore EACCES/EPERM/other fs check errors
    }
  }

  return dead;
}

/**
 * Validate whether a non-verbatim `postmortem` candidate meets minimum SNR quality standards:
 * - Content length >= 80 chars
 * - Covers >= 2 of 4 structural dimensions: symptom/现象, root cause/根因, fix/处理, verification/验证
 * - Contains >= 1 technical anchor or code/command token
 * - Contains no `<truncated N bytes>` markers, `TODO`/`TBD` placeholders, or dead local `file:///` links
 */
export function validatePostmortemQuality(
  input: PostmortemQualityInput
): PostmortemQualityResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const title = (input.title ?? '').trim();
  const content = (input.content ?? '').trim();
  const combined = `${title}\n${content}`;

  if (content.length < 80) {
    errors.push(
      `Postmortem body is too short (${content.length} chars; minimum 80 chars required).`
    );
  }

  const dimensions: string[] = [];
  if (SYMPTOM_CUE_RE.test(combined)) dimensions.push('symptom');
  if (ROOT_CAUSE_CUE_RE.test(combined)) dimensions.push('root_cause');
  if (FIX_CUE_RE.test(combined)) dimensions.push('fix');
  if (VERIFICATION_CUE_RE.test(combined)) dimensions.push('verification');

  if (dimensions.length < 2) {
    errors.push(
      `Postmortem must cover at least 2 of (symptom/现象, root cause/根因, fix/处理, verification/验证); found ${dimensions.length}${dimensions.length > 0 ? ` (${dimensions.join(', ')})` : ''}.`
    );
  } else if (!dimensions.includes('verification')) {
    warnings.push('Consider adding verification/验证 evidence confirming the fix.');
  }

  const hasExplicitAnchors =
    Array.isArray(input.anchors) &&
    input.anchors.some((a) => typeof a === 'string' && a.trim().length > 0);
  const hasTechnicalToken = TECHNICAL_TOKEN_RE.test(combined);
  if (!hasExplicitAnchors && !hasTechnicalToken) {
    errors.push(
      'Postmortem must include at least 1 technical anchor, error string, config key, or code/command token.'
    );
  }

  if (TRUNCATED_MARKER_RE.test(content)) {
    errors.push('Postmortem contains "<truncated N bytes>" placeholder content.');
  }

  if (PLACEHOLDER_MARKER_RE.test(content)) {
    errors.push('Postmortem contains unfinished TODO/TBD placeholder text.');
  }

  const deadLinks = findDeadLocalFileLinks(content);
  if (deadLinks.length > 0) {
    errors.push(
      `Postmortem references dead local file link(s): ${deadLinks.slice(0, 3).join(', ')}.`
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
