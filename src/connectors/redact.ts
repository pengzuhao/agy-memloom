/**
 * Secret redaction and large-blob sanitization utilities.
 *
 * All MemLoom connectors MUST pass extracted text through `redactSecrets`
 * before anything enters the distiller or Markdown vault.
 */

export interface RedactResult {
  text: string;
  redactedCount: number;
  matchedKinds: string[];
}

interface RedactionRule {
  kind: string;
  pattern: RegExp;
  replace: string | ((substring: string, ...args: unknown[]) => string);
}

const TRIVIAL_PLACEHOLDERS = new Set([
  'placeholder',
  'example',
  'your_token',
  'your-token',
  'your_api_key',
  'your-api-key',
  'your_secret',
  'your-secret',
  'changeme',
  'replace_me',
  'replace-me',
  'redacted',
  'undefined',
  'null',
  'true',
  'false',
  'required',
  'optional',
  'password',
  'secret_key',
  'access_token',
]);

function isTrivialSecretPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  if (
    value.startsWith('[REDACTED') ||
    value.startsWith('<') ||
    value.startsWith('***') ||
    value.startsWith('/') ||
    value.startsWith('./') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://')
  ) {
    return true;
  }
  return TRIVIAL_PLACEHOLDERS.has(lower);
}

const REDACTION_RULES: RedactionRule[] = [
  {
    kind: 'private_key',
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  {
    kind: 'feishu_webhook',
    pattern:
      /https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{8,}/gi,
    replace: '[REDACTED_WEBHOOK_URL]',
  },
  {
    kind: 'slack_webhook',
    pattern:
      /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{12,}/gi,
    replace: '[REDACTED_WEBHOOK_URL]',
  },
  {
    kind: 'discord_webhook',
    pattern:
      /https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]{16,}/gi,
    replace: '[REDACTED_WEBHOOK_URL]',
  },
  {
    kind: 'wecom_webhook',
    pattern:
      /https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9_-]{8,}/gi,
    replace: '[REDACTED_WEBHOOK_URL]',
  },
  {
    kind: 'jwt',
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: '[REDACTED_JWT]',
  },
  {
    kind: 'github_token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
    replace: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    kind: 'github_pat',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
    replace: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    kind: 'huggingface_token',
    pattern: /\bhf_[A-Za-z0-9]{16,}\b/g,
    replace: '[REDACTED_HF_TOKEN]',
  },
  {
    kind: 'aws_access_key',
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replace: '[REDACTED_AWS_KEY]',
  },
  {
    kind: 'aliyun_access_key',
    pattern: /\bLTAI[A-Za-z0-9]{12,24}\b/g,
    replace: '[REDACTED_CLOUD_KEY]',
  },
  {
    kind: 'google_api_key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    kind: 'slack_token',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: '[REDACTED_SLACK_TOKEN]',
  },
  {
    kind: 'openai_style_key',
    pattern: /\bsk-(?:proj-|ant-|live-|test-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    kind: 'stripe_key',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    kind: 'gitlab_token',
    pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
    replace: '[REDACTED_GITLAB_TOKEN]',
  },
  {
    kind: 'npm_token',
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: '[REDACTED_NPM_TOKEN]',
  },
  {
    kind: 'pypi_token',
    pattern: /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
    replace: '[REDACTED_PYPI_TOKEN]',
  },
  {
    kind: 'telegram_bot_token',
    pattern: /\b\d{8,11}:AA[A-Za-z0-9_-]{30,}\b/g,
    replace: '[REDACTED_BOT_TOKEN]',
  },
  {
    kind: 'bearer_token',
    pattern: /\b(Bearer\s+)([A-Za-z0-9\-._~+/]{12,}=*)/gi,
    replace: '$1[REDACTED_TOKEN]',
  },
  {
    kind: 'basic_auth',
    pattern: /\b(Basic\s+)([A-Za-z0-9+/]{12,}={0,2})/gi,
    replace: '$1[REDACTED_TOKEN]',
  },
  {
    kind: 'url_credentials',
    pattern:
      /((?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp):\/\/[^/\s:@]*:)([^/\s@]+)(@)/gi,
    replace: '$1[REDACTED_PASSWORD]$3',
  },
  {
    kind: 'named_secret_assignment',
    pattern:
      /(\b(?:aws_secret_access_key|alibaba_cloud_access_key_secret|access_key_secret|secret_access_key|api[_-]?key|api[_-]?secret|access[_-]?key|secret[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?token|client[_-]?secret|db[_-]?password|database[_-]?password|password|passwd|pwd|token|secret|ak|sk)\b\s*[:=：]\s*["'`]?)([^\s"'`,;，。；)）\]】]{8,})(["'`]?)/gi,
    replace: (_match, prefix, value, suffix) => {
      const val = String(value);
      if (isTrivialSecretPlaceholder(val)) {
        return `${String(prefix)}${val}${String(suffix)}`;
      }
      return `${String(prefix)}[REDACTED_SECRET]${String(suffix)}`;
    },
  },
  {
    kind: 'zh_secret_assignment',
    pattern:
      /((?:密码|口令|密钥|秘钥|令牌)\s*[:=：]\s*["'`]?)([^\s"'`,;，。；)）\]】]{8,})(["'`]?)/g,
    replace: (_match, prefix, value, suffix) => {
      const val = String(value);
      if (isTrivialSecretPlaceholder(val)) {
        return `${String(prefix)}${val}${String(suffix)}`;
      }
      return `${String(prefix)}[REDACTED_SECRET]${String(suffix)}`;
    },
  },
];

/**
 * Redact obvious secrets (API keys, bearer tokens, AK/SK, private keys, JWTs,
 * credentialed URLs) and return both the sanitized text and match metadata.
 */
export function redactSecretsWithReport(input: string): RedactResult {
  if (!input) {
    return { text: input, redactedCount: 0, matchedKinds: [] };
  }

  let text = input;
  let redactedCount = 0;
  const matchedKinds = new Set<string>();

  for (const rule of REDACTION_RULES) {
    rule.pattern.lastIndex = 0;
    const before = text;
    let countForRule = 0;

    text = text.replace(rule.pattern, (...args: unknown[]) => {
      const fullMatch = String(args[0]);
      if (fullMatch.includes('[REDACTED')) {
        return fullMatch;
      }
      const replaced =
        typeof rule.replace === 'function'
          ? rule.replace(fullMatch, ...args.slice(1))
          : fullMatch.replace(new RegExp(rule.pattern.source, rule.pattern.flags.replace('g', '')), rule.replace);

      if (replaced !== fullMatch) {
        countForRule += 1;
      }
      return replaced;
    });

    if (countForRule > 0 && text !== before) {
      redactedCount += countForRule;
      matchedKinds.add(rule.kind);
    }
  }

  return {
    text,
    redactedCount,
    matchedKinds: Array.from(matchedKinds),
  };
}

/** Redact secrets from text, returning only the sanitized string. */
export function redactSecrets(input: string): string {
  return redactSecretsWithReport(input).text;
}

/** Check whether a string appears to contain any unredacted secret patterns. */
export function hasLikelySecrets(input: string): boolean {
  return redactSecretsWithReport(input).redactedCount > 0;
}

/**
 * Strip embedded base64 data URIs and giant raw binary/base64 blobs,
 * and optionally truncate oversized raw tool dumps.
 */
export function sanitizeRawDump(
  input: string,
  maxChars = 4000
): string {
  if (!input) return '';

  // 1. Replace data:...;base64,... URIs
  let cleaned = input.replace(
    /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=\r\n]{64,}/g,
    '[OMITTED_BASE64_DATA_URI]'
  );

  // 2. Replace long uninterrupted base64-looking blobs (>= 240 chars with no whitespace)
  cleaned = cleaned.replace(
    /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{240,}={0,2}(?![A-Za-z0-9+/=])/g,
    '[OMITTED_BASE64_BLOB]'
  );

  // 3. Collapse excessive blank lines
  cleaned = cleaned.replace(/\r\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();

  // 4. Truncate giant single-turn dumps
  if (maxChars > 0 && cleaned.length > maxChars) {
    const headLen = Math.floor(maxChars * 0.75);
    const tailLen = Math.max(0, maxChars - headLen - 40);
    const head = cleaned.slice(0, headLen).trimEnd();
    const tail = tailLen > 0 ? cleaned.slice(-tailLen).trimStart() : '';
    cleaned = tail
      ? `${head}\n\n[... truncated ${cleaned.length - headLen - tailLen} chars ...]\n\n${tail}`
      : `${head}\n\n[... truncated ${cleaned.length - headLen} chars ...]`;
  }

  return cleaned;
}
