import { redactSecrets } from '../connectors/redact.js';

/**
 * Bilingual domain glossary mapping common engineering/ops/architecture concepts
 * across Chinese and English so FTS5 search hits synonyms without a heavy vector DB.
 */
const BILINGUAL_SYNONYM_GROUPS: Array<{ pattern: RegExp; terms: string[] }> = [
  {
    pattern: /sqlite|fts5|wal_checkpoint|node-sqlite3-wasm/i,
    terms: ['sqlite', 'fts5', '全文检索', '数据库'],
  },
  {
    pattern: /postgres(?:ql)?|pgbouncer|psql|postgres连接池/i,
    terms: ['postgresql', 'pgbouncer', '数据库', '连接池'],
  },
  {
    pattern: /连接池|connection\s*pool|pool_mode|max_connections/i,
    terms: ['连接池', 'connection pool'],
  },
  {
    pattern: /\bredis\b|slowlog|maxclients|缓存/i,
    terms: ['redis', '缓存', 'cache'],
  },
  {
    pattern: /\boom(?:killed)?\b|exit\s*code\s*137|内存溢出|内存泄漏|memory\s*leak/i,
    terms: ['oom', 'oomkilled', '内存溢出', 'memory'],
  },
  {
    pattern: /\bk8s\b|kubernetes|kubectl|helm|coredns|\bpod\b|容器编排/i,
    terms: ['kubernetes', 'k8s', 'kubectl', '容器'],
  },
  {
    pattern: /\bdocker\b|dockerfile|容器|镜像|container/i,
    terms: ['docker', '容器', 'container'],
  },
  {
    pattern: /\bdns\b|ndots|coredns|fqdn|域名解析/i,
    terms: ['dns', '域名解析', 'ndots'],
  },
  {
    pattern: /\btimeout\b|etimedout|超时/i,
    terms: ['timeout', '超时'],
  },
  {
    pattern: /\bproxy\b|代理|vpn|clash|http_proxy/i,
    terms: ['proxy', '代理'],
  },
  {
    pattern: /\bauth\b|oauth|jwt|rbac|鉴权|认证|权限/i,
    terms: ['auth', '鉴权', '权限'],
  },
  {
    pattern: /\btls\b|\bssl\b|https|证书|certificate/i,
    terms: ['tls', 'ssl', '证书'],
  },
  {
    pattern: /\bnginx\b|\benvoy\b|ingress|网关|gateway/i,
    terms: ['nginx', '网关', 'gateway'],
  },
  {
    pattern: /\btypescript\b|\btsc\b|nodenext|esm/i,
    terms: ['typescript', 'esm'],
  },
  {
    pattern: /\bnode\.?js\b|\bnodejs\b|\bnpm\b|\bpnpm\b|\byarn\b/i,
    terms: ['nodejs', 'npm'],
  },
  {
    pattern: /\bpython\b|\bpytest\b|\buv\b|\bpip\b/i,
    terms: ['python', 'pytest'],
  },
  {
    pattern: /\bgolang\b|\bgo\s+\d|gomemlimit/i,
    terms: ['golang', 'go'],
  },
  {
    pattern: /\bvitest\b|\bjest\b|单测|单元测试|unit\s*test/i,
    terms: ['vitest', '单测', 'test'],
  },
  {
    pattern: /\bgit\b|commit|branch|rollback|回滚|版本控制/i,
    terms: ['git', '回滚', 'rollback'],
  },
  {
    pattern: /\bdeploy\b|rollout|发布|部署|上线/i,
    terms: ['deploy', '部署', '发布'],
  },
  {
    pattern: /\bmcp\b|model\s+context\s+protocol/i,
    terms: ['mcp', '工具协议'],
  },
  {
    pattern: /\bllm\b|openai|ollama|gemini|anthropic|embedding|大模型|向量/i,
    terms: ['llm', '大模型', 'embedding'],
  },
  {
    pattern: /postmortem|root\s*cause|incident|复盘|根因|故障|排障|踩坑/i,
    terms: ['复盘', 'postmortem', '根因', '排障'],
  },
  {
    pattern: /preference|convention|\brule\b|规范|约定|偏好|铁律|禁止/i,
    terms: ['规范', 'rule', '偏好'],
  },
  {
    pattern: /config|env\s*var|配置|环境变量|端口|\bport\b/i,
    terms: ['配置', 'config', '端口'],
  },
  {
    pattern: /lock|deadlock|mutex|竞态|死锁|锁/i,
    terms: ['lock', '锁', '死锁'],
  },
  {
    pattern: /markdown|yaml|frontmatter|obsidian|wiki/i,
    terms: ['markdown', 'frontmatter', '知识库'],
  },
  {
    pattern: /backup|snapshot|备份|快照/i,
    terms: ['backup', '备份', 'snapshot'],
  },
];

const GENERIC_TAGS = new Set([
  'note',
  'fact',
  'decision',
  'lesson',
  'preference',
  'source',
  'rule',
  'postmortem',
  'working',
  'manual',
  'antigravity',
  'agent-jsonl',
  'markdown-dir',
  'local-files',
  'web-url',
  'bookmarks-json',
  'pdf',
  'needs-review',
  'prompt-injection-suspect',
]);

const EN_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'onto',
  'when',
  'where',
  'what',
  'which',
  'while',
  'about',
  'after',
  'before',
  'above',
  'below',
  'under',
  'over',
  'only',
  'just',
  'also',
  'more',
  'most',
  'some',
  'such',
  'very',
  'then',
  'than',
  'will',
  'would',
  'should',
  'could',
  'must',
  'have',
  'has',
  'had',
  'been',
  'being',
  'were',
  'are',
  'was',
  'not',
  'use',
  'using',
  'used',
  'make',
  'keep',
  'need',
  'needs',
  'always',
  'never',
  'prefer',
  'avoid',
  'check',
  'first',
  'default',
  'note',
  'notes',
  'file',
  'files',
  'line',
  'lines',
  'data',
  'info',
  'here',
  'there',
  'their',
  'they',
  'them',
  'your',
  'ours',
  'http',
  'https',
  'true',
  'false',
  'null',
  'none',
]);

const ZH_STOPWORDS = new Set([
  '我们',
  '以后',
  '默认',
  '优先',
  '使用',
  '不要',
  '避免',
  '必须',
  '需要',
  '可以',
  '应该',
  '通过',
  '进行',
  '以及',
  '或者',
  '如果',
  '因为',
  '所以',
  '但是',
  '然后',
  '一个',
  '这个',
  '那个',
  '所有',
  '当前',
  '已经',
  '方式',
  '方案',
  '问题',
  '原因',
  '情况',
  '说明',
  '注意',
  '记录',
  '内容',
  '信息',
  '处理',
  '执行',
  '检查',
  '确认',
  '发现',
  '导致',
  '解决',
  '修复',
  '排查',
]);

const KNOWN_ERROR_CODE_RE =
  /\b(?:OOMKilled|CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENOENT|EACCES|EPERM|EADDRINUSE|EPIPE|EISDIR|EMFILE|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_CORRUPT|SQLITE_CONSTRAINT|ORA-\d{4,5}|PG\d{4,5}|ERR_[A-Z0-9_]{3,}|HTTP\s*[45]\d\d(?:\s+[A-Za-z][A-Za-z ]{2,28})?|[A-Z][A-Za-z0-9]*(?:Error|Exception))\b/g;

const EXIT_CODE_RE = /\bexit\s+code\s+[1-9]\d*\b/gi;

const VERSION_PRECONDITION_RE =
  /\b(?:Node(?:\.js)?|PostgreSQL|Postgres|SQLite|Python|Go|Golang|Kubernetes|K8s|Docker|Helm|Redis|Nginx|TypeScript|Vitest|React|macOS|Ubuntu|Debian|Alpine|v)\s*(?:>=|<=|>|<|==|=)?\s*v?\d+\.\d+(?:\.\d+)?\+?(?:\s*-\s*\d+(?:\.\d+)?)?/gi;

const CLI_COMMAND_PREFIX_RE =
  /^(?:kubectl|helm|docker|docker-compose|git|npm|npx|pnpm|yarn|vitest|pytest|go|cargo|systemctl|journalctl|curl|psql|pg_dump|pg_restore|redis-cli|sqlite3|nginx|ssh|scp|rsync|chmod|chown|make|tsc|node|python3?|PRAGMA|aliyun|tccli|vaultctl|ossutil|gh|crane)\b/i;

/** Default anchor cap for general memory types. */
export const DEFAULT_MAX_ANCHORS = 12;
/** Expanded anchor cap for `postmortem` and `rule` entries carrying rich technical signals. */
export const POSTMORTEM_RULE_MAX_ANCHORS = 24;

const BANNED_EXACT_AGENT_ANCHORS = new Set<string>([
  'ui-dev',
  'dream-dev',
  'vault-cleaner',
  'retrieval-sql-dev',
  'mcp-ide-dev',
  'vault-dream-dev',
  'ingest-sync-dev',
  'swarm-monitor',
  'code-reviewer',
  'test-runner',
  'doc-writer',
]);

const BANNED_AGENT_SUFFIX_RE =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:dev|auditor|researcher|cleaner|reviewer|planner|architect|coordinator|worker|agent|helper|verifier|shepherd|monitor|orchestrator|investigator)$/i;

/**
 * Return true when a candidate anchor is a generic kebab-case swarm/agent worker name
 * (e.g. `ui-dev`, `dream-dev`, `vault-cleaner`, `security-auditor`, `web-researcher`)
 * that would pollute technical anchor extraction.
 */
export function isBannedAgentAnchor(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  // Never ban CLI flags (`--dev`), paths (`/foo/bar-dev`), backslash commands, or key=val pairs
  if (/^[-/\\[]/.test(trimmed) || /[/:=.\\ ]/.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (BANNED_EXACT_AGENT_ANCHORS.has(lower)) {
    return true;
  }
  return BANNED_AGENT_SUFFIX_RE.test(lower);
}

/** Resolve default anchor cap based on memory type (`24` for `postmortem`/`rule`, `12` otherwise). */
export function resolveMaxAnchorsForType(type?: string): number {
  return type === 'postmortem' || type === 'rule'
    ? POSTMORTEM_RULE_MAX_ANCHORS
    : DEFAULT_MAX_ANCHORS;
}

const BACKSLASH_META_CMD_RE =
  /(?:^|[\s(`'"])(\\[a-zA-Z][a-zA-Z0-9_-]{2,32})(?=$|[\s)`'",:;。，])/g;

const CLI_LONG_FLAG_RE =
  /(?:^|[\s(`'"])(--[a-zA-Z0-9][a-zA-Z0-9-]{2,40}(?:=[^\s)`'",;]+)?)(?=$|[\s)`'",;。，])/g;

const ROUTE_OR_ABS_PATH_RE =
  /(?:^|[\s(`'"])(\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+)(?=$|[\s)`'",:;。，])/g;

const BRACKETED_LOG_PREFIX_RE =
  /(\[[a-zA-Z][a-zA-Z0-9_-]*[._:][a-zA-Z0-9_.-]{1,40}\](?!\()(?:\s*[A-Za-z0-9][A-Za-z0-9 _.:-]{2,56}\.?)?)/g;

const IPV4_OR_WILDCARD_RE =
  /\b(\d{1,3}\.\d{1,3}\.(?:\d{1,3}|x)\.(?:\d{1,3}|x)(?:\/\d{1,2})?)\b/gi;

const CONFIG_KV_RE =
  /\b(?:[a-z][a-z0-9_.-]{1,32}(?:=|:)(?:[a-zA-Z0-9_./:@+-]{1,40})|[A-Z][A-Z0-9_]{2,36}(?:=[a-zA-Z0-9_./:@+-]{1,40})?)\b/g;

const NON_ANCHOR_UPPER_WORDS = new Set([
  'HTTP',
  'HTTPS',
  'JSON',
  'YAML',
  'HTML',
  'SQL',
  'CLI',
  'API',
  'URL',
  'URI',
  'DNS',
  'TCP',
  'UDP',
  'TLS',
  'SSL',
  'SSH',
  'CPU',
  'RAM',
  'OOM',
  'TTL',
  'MCP',
  'LLM',
  'SDK',
  'EOF',
  'TODO',
  'FIXME',
  'NOTE',
  'WARN',
  'INFO',
  'DEBUG',
  'TRUE',
  'FALSE',
  'NULL',
  'UUID',
  'GUID',
  'UTF',
  'ASCII',
  'POSIX',
  'WASM',
  'ABI',
  'RRF',
  'CJK',
  'ESM',
  'LRU',
  'CSRF',
  'SSRF',
  'MINJA',
  'ACID',
  'RBAC',
  'JWT',
  'FQDN',
  'WAL',
  'FTS',
]);

/**
 * Normalize and deduplicate bilingual trigger keywords (merging optional `aliases`).
 * Preserves readable casing while deduplicating case-insensitively.
 */
export function normalizeKeywords(
  keywords?: string[],
  aliases?: string[]
): string[] {
  const combined: unknown[] = [
    ...(Array.isArray(keywords) ? keywords : []),
    ...(Array.isArray(aliases) ? aliases : []),
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of combined) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().replace(/\s+/g, ' ');
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
}

/**
 * Normalize hard technical anchors while preserving exact verbatim casing & punctuation.
 * Deduplicates by exact string equality and skips empty/newline-corrupted strings.
 */
export function normalizeAnchors(anchors?: string[]): string[] {
  if (!Array.isArray(anchors)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of anchors) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim();
    if (!cleaned || cleaned.includes('\n') || cleaned.includes('\r')) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

/**
 * Lightweight zero-LLM bilingual trigger keyword extractor (typically 5–8 ZH/EN terms).
 * Combines domain synonym expansion, salient ASCII/technical identifiers, CJK phrases,
 * and non-generic tags so FTS5 recalls bilingual synonyms without a vector DB.
 */
export function extractBilingualKeywords(
  title: string,
  content: string,
  tags: string[] = [],
  maxCount = 8
): string[] {
  const safeTitle = redactSecrets(title || '');
  const safeContent = redactSecrets(content || '');
  const combined = `${safeTitle}\n${safeContent}`;
  const seen = new Set<string>();
  const keywords: string[] = [];

  const add = (term: string): boolean => {
    const cleaned = term.trim().replace(/\s+/g, ' ');
    if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return false;
    if (/^https?:\/\//i.test(cleaned) || /^file:\/\//i.test(cleaned)) return false;
    if (/^\d+$/.test(cleaned)) return false;
    if (/redacted/i.test(cleaned)) return false;
    const key = cleaned.toLowerCase();
    if (EN_STOPWORDS.has(key) || ZH_STOPWORDS.has(cleaned)) return false;
    if (seen.has(key)) return false;
    seen.add(key);
    keywords.push(cleaned);
    return keywords.length >= maxCount;
  };

  // 1. Bilingual domain synonym hits (highest recall value for ZH<->EN bridging)
  for (const group of BILINGUAL_SYNONYM_GROUPS) {
    if (group.pattern.test(combined)) {
      for (const term of group.terms) {
        if (add(term)) return keywords;
      }
    }
  }

  // 2. Non-generic explicit tags
  for (const tag of tags) {
    const lower = tag.trim().toLowerCase();
    if (lower && !GENERIC_TAGS.has(lower)) {
      if (add(lower)) return keywords;
    }
  }

  // 3. Salient backticked identifiers or technical terms in title & content
  for (const match of combined.matchAll(/`([^`\n]{2,40})`/g)) {
    const token = match[1]?.trim() ?? '';
    if (!token || token.includes(' ') || token.includes('/') || token.includes('\\')) {
      continue;
    }
    if (add(token)) return keywords;
  }

  // 4. Salient CJK noun phrases (2-4 chars) from title first, then content
  const cjkSources = [safeTitle, safeContent];
  for (const src of cjkSources) {
    for (const seg of src.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      const phrase = seg[0];
      if (!phrase) continue;
      if (phrase.length <= 4) {
        if (add(phrase)) return keywords;
      } else {
        // Split longer CJK clause around common particles and emit 2-4 char chunks
        const parts = phrase.split(/[的了在是和与对为将把被让给向从到以于及或而并但仍也均都已未不再仅只]/);
        for (const p of parts) {
          if (p.length >= 2 && p.length <= 6) {
            if (add(p.length > 4 ? p.slice(0, 4) : p)) return keywords;
          }
        }
      }
    }
  }

  // 5. Salient English/technical tokens from title first, then content
  for (const src of [safeTitle, safeContent]) {
    for (const m of src.matchAll(/\b[a-zA-Z][a-zA-Z0-9_-]{2,28}\b/g)) {
      const tok = m[0];
      if (!tok) continue;
      if (add(tok.toLowerCase())) return keywords;
    }
  }

  return keywords;
}

/**
 * Lightweight zero-LLM extractor for hard technical anchors that consolidation MUST
 * preserve verbatim: error codes, CLI commands, syntax-prefixed tokens (`\restrict`,
 * `--no-owner`, `/internal/admin`, `[eci.imagecache]`), config keys/values, and
 * version preconditions.
 *
 * Raises default anchor cap from `12` to `24` for `postmortem`/`rule` entries.
 */
export function extractHardAnchors(
  title: string,
  content: string,
  maxCountOrOptions?: number | { maxCount?: number; type?: string }
): string[] {
  const maxCount =
    typeof maxCountOrOptions === 'number'
      ? maxCountOrOptions
      : (maxCountOrOptions?.maxCount ??
        resolveMaxAnchorsForType(maxCountOrOptions?.type));
  const combined = redactSecrets(`${title || ''}\n${content || ''}`);
  const seen = new Set<string>();
  const anchors: string[] = [];

  const add = (raw: string, preserveTrailingDot = false): boolean => {
    let cleaned = redactSecrets(raw)
      .trim()
      .replace(/^[$#]\s+/, '');
    cleaned = preserveTrailingDot
      ? cleaned.replace(/[,;。，；]+$/, '').trim()
      : cleaned.replace(/[.,;。，；]+$/, '').trim();
    if (
      !cleaned ||
      cleaned.length < 3 ||
      cleaned.length > 120 ||
      cleaned.includes('\n') ||
      cleaned.includes('\r')
    ) {
      return false;
    }
    // Never capture redacted secret placeholders as anchors
    if (/\[REDACTED/i.test(cleaned)) {
      return false;
    }
    // Ban generic kebab-case agent/worker names from polluting technical anchors
    if (isBannedAgentAnchor(cleaned)) {
      return false;
    }
    if (seen.has(cleaned)) return false;
    seen.add(cleaned);
    anchors.push(cleaned);
    return anchors.length >= maxCount;
  };

  // 1. Inline backticked commands, flags, syntax-prefixed tokens, config keys, PRAGMAs, error codes
  for (const m of combined.matchAll(/`([^`\n]{3,110})`/g)) {
    const snippet = m[1]?.trim() ?? '';
    if (!snippet) continue;
    const isCommand = CLI_COMMAND_PREFIX_RE.test(snippet);
    const isLeadingSyntaxPrefix =
      /^\\[a-zA-Z_][a-zA-Z0-9_-]*(?:\s+[^\s]{1,40})?$/.test(snippet) ||
      /^\/[a-zA-Z0-9._~/-]{2,80}$/.test(snippet) ||
      /^\[[a-zA-Z][a-zA-Z0-9_-]*[._:][a-zA-Z0-9_.-]{1,40}\](?:[^\n`]{0,60})?$/.test(
        snippet
      );
    const isIpv4Pattern =
      /^\d{1,3}\.\d{1,3}\.(?:\d{1,3}|x)\.(?:\d{1,3}|x)(?:\/\d{1,2})?$/i.test(
        snippet
      );
    const isConfigOrFlag =
      /^--[a-z0-9][a-z0-9-]*(=[^\s]+)?$/i.test(snippet) ||
      /^[a-zA-Z_][a-zA-Z0-9_.-]*[:=][^\s]+$/.test(snippet) ||
      /^[A-Z][A-Z0-9_]{3,}$/.test(snippet) ||
      /^[a-z][a-z0-9]*[-_][a-z0-9-_]+$/i.test(snippet) ||
      /\([^)]{1,40}\)/.test(snippet);
    if (isCommand || isLeadingSyntaxPrefix || isIpv4Pattern || isConfigOrFlag) {
      const keepDot = snippet.startsWith('[') && snippet.endsWith('.');
      if (add(snippet, keepDot)) return anchors;
      if (snippet.startsWith('[')) {
        const tagOnly = snippet.match(/^(\[[^\]]+\])/)?.[1];
        if (tagOnly && tagOnly !== snippet && add(tagOnly)) return anchors;
      }
    }
  }

  // 2. Shell/CLI command lines (e.g. `$ kubectl describe pod ...` or fenced bash lines)
  for (const line of combined.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const stripped = trimmed.replace(/^[$]\s+/, '');
    if (
      (trimmed.startsWith('$ ') || CLI_COMMAND_PREFIX_RE.test(stripped)) &&
      stripped.includes(' ') &&
      !stripped.startsWith('#') &&
      stripped.length <= 120
    ) {
      if (add(stripped)) return anchors;
    }
  }

  // 2b. Leading-syntax technical prefixes in prose: `\restrict`, `--no-owner`, `/internal/admin`, `[eci.imagecache]...`, IPv4/wildcard IPv4
  for (const m of combined.matchAll(BACKSLASH_META_CMD_RE)) {
    if (m[1] && add(m[1])) return anchors;
  }
  for (const m of combined.matchAll(BRACKETED_LOG_PREFIX_RE)) {
    const full = m[1]?.trim() ?? '';
    if (!full) continue;
    if (add(full, full.endsWith('.'))) return anchors;
    const tagOnly = full.match(/^(\[[^\]]+\])/)?.[1];
    if (tagOnly && tagOnly !== full && add(tagOnly)) return anchors;
  }
  for (const m of combined.matchAll(CLI_LONG_FLAG_RE)) {
    const flag = m[1]?.trim() ?? '';
    if (flag && !/^--(?:help|version)$/i.test(flag)) {
      if (add(flag)) return anchors;
    }
  }
  for (const m of combined.matchAll(ROUTE_OR_ABS_PATH_RE)) {
    const route = m[1]?.trim() ?? '';
    if (route && add(route)) return anchors;
  }
  for (const m of combined.matchAll(IPV4_OR_WILDCARD_RE)) {
    const ip = m[1]?.trim() ?? '';
    const octets = ip.split('/')[0]?.split('.') ?? [];
    const first = Number(octets[0]);
    const second = Number(octets[1]);
    if (
      Number.isFinite(first) &&
      first >= 1 &&
      first <= 255 &&
      Number.isFinite(second) &&
      second >= 0 &&
      second <= 255
    ) {
      if (add(ip)) return anchors;
    }
  }

  // 3. Exact error codes, exceptions, and exit codes
  for (const m of combined.matchAll(KNOWN_ERROR_CODE_RE)) {
    if (m[0] && add(m[0])) return anchors;
  }
  for (const m of combined.matchAll(EXIT_CODE_RE)) {
    if (m[0] && add(m[0])) return anchors;
  }

  // 4. Version preconditions (e.g., "Node >= 20.11", "PostgreSQL 15+", "SQLite 3.55.0")
  for (const m of combined.matchAll(VERSION_PRECONDITION_RE)) {
    const val = m[0]?.trim() ?? '';
    // Avoid bare "v1.0" unless accompanied by >= / + or product name
    if (val && !/^v\d+\.\d+$/i.test(val)) {
      if (add(val)) return anchors;
    }
  }

  // 5. Config keys, key=value, key:value (e.g. ndots:5, max_connections=200, GOMEMLIMIT=...)
  for (const m of combined.matchAll(CONFIG_KV_RE)) {
    const token = m[0]?.trim() ?? '';
    if (!token) continue;
    // Skip URLs/schemes, timestamps, memory IDs, and generic acronyms
    if (
      /^(?:https?|file|mailto|memory|project|scope|tag|id|type|status|title):/i.test(
        token
      ) ||
      /^\d{1,2}:\d{2}/.test(token) ||
      NON_ANCHOR_UPPER_WORDS.has(token)
    ) {
      continue;
    }
    // Accept explicit key=value, key:value (with digit/flag/config value), or ALL_CAPS env vars with underscore
    const isEnvVar = /^[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}(?:=[^\s]+)?$/.test(token);
    const isKeyEquals = /^[a-zA-Z_][a-zA-Z0-9_.-]{1,32}=[^\s]+$/.test(token);
    const isKeyColonConfig = /^[a-z][a-z0-9_.-]{1,24}:(?:\d+|true|false|[a-z0-9._-]+)$/i.test(
      token
    );
    if (isEnvVar || isKeyEquals || isKeyColonConfig) {
      if (add(token)) return anchors;
    }
  }

  return anchors;
}
