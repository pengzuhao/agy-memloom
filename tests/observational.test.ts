import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConversationMessage } from '../src/types.js';
import {
  ObservationalMemory,
  Observer,
  Reflector,
  estimateMessagesTokens,
  estimateObservationsTokens,
  estimateTokens,
  parseMessagesFromJsonl,
} from '../src/observational/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `memloom-obs-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Token Counter (CJK + Latin)', () => {
  it('estimates tokens accurately for empty, English, Chinese, and mixed messages', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('   ')).toBe(0);

    const enTokens = estimateTokens('This is a concise engineering note.');
    expect(enTokens).toBeGreaterThanOrEqual(7);
    expect(enTokens).toBeLessThanOrEqual(15);

    const zhTokens = estimateTokens('排查发现根因在于内存限制过小导致OOM');
    expect(zhTokens).toBeGreaterThanOrEqual(14);

    const msgs: ConversationMessage[] = [
      { role: 'user', content: 'Hello world' },
      { role: 'tool', toolName: 'kubectl', content: 'pod/api-1 OOMKilled' },
    ];
    expect(estimateMessagesTokens(msgs)).toBeGreaterThan(estimateTokens('Hello world'));
  });
});

describe('Observer (Heuristic + Optional LLM with Fallback)', () => {
  it('compresses large tool outputs, classifies ZH/EN priority, drops filler, and redacts secrets', async () => {
    const observer = new Observer({
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    });

    const giantToolDump = [
      'Initializing Kubernetes pod inspection...',
      ...Array.from({ length: 80 }, (_, i) => `debug log line ${i}: checking container state ok`),
      'ERROR: container api-server exited with exit code 137 (OOMKilled)',
      'Authorization: Bearer superSecretBearerToken9988776655',
    ].join('\n');

    const messages: ConversationMessage[] = [
      { id: 'm1', role: 'user', content: '好的' }, // pure filler -> dropped
      {
        id: 'm2',
        role: 'user',
        timestamp: '2026-12-23T11:00:00.000Z',
        content: '以后默认在生产环境开启 GOMEMLIMIT，切勿关闭内存监控。',
      },
      {
        id: 'm3',
        role: 'tool',
        toolName: 'kubectl_describe',
        timestamp: '2026-12-23T11:01:00.000Z',
        content: giantToolDump,
      },
      {
        id: 'm4',
        role: 'assistant',
        timestamp: '2026-12-23T11:02:00.000Z',
        content:
          'We decided to bump memory limit from 512Mi to 1Gi. Root cause: sudden traffic spike caused OOMKilled.',
      },
    ];

    const items = await observer.observe(messages);
    expect(items.length).toBeGreaterThanOrEqual(3);

    // Pure filler dropped
    expect(items.some((o) => o.summary === '好的')).toBe(false);

    // High-priority items tagged properly
    const pref = items.find((o) => o.summary.includes('GOMEMLIMIT'));
    expect(pref?.priority).toBe('high');
    expect(pref?.category).toBe('preference');

    const toolObs = items.find((o) => o.category === 'tool_result');
    expect(toolObs).toBeDefined();
    expect(toolObs?.priority).toBe('high');
    expect(toolObs?.summary).toContain('OOMKilled');
    expect(toolObs?.summary.length).toBeLessThan(260);
    expect(toolObs?.summary).not.toContain('superSecretBearerToken9988776655');

    // Huge compression ratio achieved
    const rawTokens = estimateMessagesTokens(messages);
    const obsTokens = estimateObservationsTokens(items);
    expect(obsTokens).toBeLessThan(rawTokens * 0.4);
  });

  it('supports optional OpenAI-compatible/Ollama LLM mode and falls back gracefully on error', async () => {
    const llmObserver = new Observer({
      llm: {
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:7b',
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    observations: [
                      {
                        priority: 'high',
                        category: 'decision',
                        summary: 'Adopted node-sqlite3-wasm for zero-native SQLite FTS5.',
                        tags: ['sqlite'],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });

    const llmRes = await llmObserver.observe([
      { role: 'assistant', content: 'We decided to use node-sqlite3-wasm.' },
    ]);
    expect(llmRes).toHaveLength(1);
    expect(llmRes[0].summary).toContain('node-sqlite3-wasm');
    expect(llmRes[0].priority).toBe('high');

    // Fallback when LLM returns HTTP 503
    const fallbackObserver = new Observer({
      llm: {
        provider: 'openai',
        apiKey: 'dummy-key',
      },
      fetchImpl: async () => new Response('unavailable', { status: 503 }),
    });
    const fallbackRes = await fallbackObserver.observe([
      { role: 'assistant', content: 'Root cause: expired TLS certificate on ingress.' },
    ]);
    expect(fallbackRes).toHaveLength(1);
    expect(fallbackRes[0].priority).toBe('high');
    expect(fallbackRes[0].summary).toContain('TLS certificate');
  });
});

describe('Reflector & ObservationalMemory Engine', () => {
  it('maintains append-only prompt-cache-stable prefixes between reflections, then condenses via Reflector', async () => {
    const engine = new ObservationalMemory('sess-cache-test', {
      observeThresholdTokens: 45,
      keepRecentMessages: 2,
      reflectThresholdTokens: 160,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    });

    // Turn 1-3: triggers first observation
    await engine.addMessage({
      id: '1',
      role: 'user',
      timestamp: '2026-12-23T11:00:00.000Z',
      content: 'Always use strict TypeScript with NodeNext ESM imports across the entire MemLoom repository.',
    });
    await engine.addMessage({
      id: '2',
      role: 'assistant',
      timestamp: '2026-12-23T11:01:00.000Z',
      content: 'We decided to store all memories as plain Markdown files with YAML frontmatter in the vault.',
    });
    const step3 = await engine.addMessage({
      id: '3',
      role: 'user',
      timestamp: '2026-12-23T11:02:00.000Z',
      content: 'Let us inspect the search index schema and check FTS5 tokenization for Chinese queries.',
    });

    expect(step3.observed).toBe(true);
    expect(step3.reflected).toBe(false);
    expect(step3.state.observations.length).toBeGreaterThanOrEqual(1);
    expect(step3.state.recentMessages).toHaveLength(2);

    const prefixAfterFirstObserve = engine.buildStablePrefix();
    expect(prefixAfterFirstObserve).toContain('## Session Observations');

    // Turn 4: triggers second observation -> prefix MUST be strictly append-only (startsWith previous prefix!)
    const step4 = await engine.addMessage({
      id: '4',
      role: 'assistant',
      timestamp: '2026-12-23T11:03:00.000Z',
      content: 'Root cause: unicode61 tokenizer splits Latin words well but does not segment Chinese phrases without CJK bigrams.',
    });
    expect(step4.observed).toBe(true);
    expect(step4.reflected).toBe(false);

    const prefixAfterSecondObserve = engine.buildStablePrefix();
    expect(prefixAfterSecondObserve.startsWith(prefixAfterFirstObserve)).toBe(true);
    expect(prefixAfterSecondObserve.length).toBeGreaterThan(prefixAfterFirstObserve.length);

    // Add more substantial turns to trigger Reflector condensation
    const moreMessages: ConversationMessage[] = [
      {
        id: '5',
        role: 'tool',
        toolName: 'vitest',
        timestamp: '2026-12-23T11:04:00.000Z',
        content: 'RUN v3.2.7\n'.repeat(25) + 'ERROR: expected status active but received inbox on markdown-dir ingest',
      },
      {
        id: '6',
        role: 'assistant',
        timestamp: '2026-12-23T11:05:00.000Z',
        content: 'Fixed direct source ingestion in pipeline.ts so markdown-dir always defaults to active status unless targetStatus is inbox.',
      },
      {
        id: '7',
        role: 'user',
        timestamp: '2026-12-23T11:06:00.000Z',
        content: '以后默认不要在 Markdown 文档中使用 Mermaid 图表，统一使用 ASCII 架构图和表格。',
      },
      {
        id: '8',
        role: 'assistant',
        timestamp: '2026-12-23T11:07:00.000Z',
        content: 'We decided to implement bi-temporal validFrom and validTo fields on every MemoryEntry for point-in-time asOf recall.',
      },
      {
        id: '9',
        role: 'user',
        timestamp: '2026-12-23T11:08:00.000Z',
        content: 'Please verify MINJA anti-poisoning rules: untrusted bookmarks and unapproved inbox items must never be auto-injected.',
      },
    ];

    const batchRes = await engine.addMessages(moreMessages);
    expect(batchRes.reflectedCount).toBeGreaterThanOrEqual(1);
    expect(batchRes.state.reflectionCount).toBeGreaterThanOrEqual(1);
    expect(batchRes.state.reflectionSummary).toContain('### Key Decisions, Rules & Lessons');

    const prompt = engine.buildContextPrompt();
    expect(prompt).toContain('## Session Reflection');
    expect(prompt).toContain('## Recent Messages');
  });

  it('persists and reloads state atomically under <vault>/.memloom/observations/<sessionId>.json and parses JSONL fixtures', async () => {
    const vaultDir = await makeTempDir('vault');

    const jsonl = [
      JSON.stringify({ role: 'user', content: 'Investigate API latency spike on port 8080.', timestamp: '2026-12-23T09:00:00.000Z' }),
      JSON.stringify({ role: 'tool', toolName: 'curl', content: 'HTTP/1.1 504 Gateway Timeout\n' + 'x'.repeat(1200), timestamp: '2026-12-23T09:01:00.000Z' }),
      JSON.stringify({ role: 'assistant', content: 'Root cause: missing index on orders.user_id caused full table scan.', timestamp: '2026-12-23T09:02:00.000Z' }),
      'MALFORMED LINE IGNORED',
    ].join('\n');

    const parsed = parseMessagesFromJsonl(jsonl);
    expect(parsed).toHaveLength(3);
    expect(parsed[1].role).toBe('tool');
    expect(parsed[1].toolName).toBe('curl');

    const mem = new ObservationalMemory('session-persist-01', {
      vaultPath: vaultDir,
      observeThresholdTokens: 50,
      keepRecentMessages: 1,
    });
    await mem.addMessages(parsed);
    await mem.flush({ forceObserve: true, forceReflect: true });

    const savedPath = await mem.save();
    expect(savedPath).toBe(
      path.join(vaultDir, '.memloom', 'observations', 'session-persist-01.json')
    );

    const sessions = await ObservationalMemory.listSessions(vaultDir);
    expect(sessions).toEqual(['session-persist-01']);

    const reloaded = await ObservationalMemory.loadFromVault(
      vaultDir,
      'session-persist-01'
    );
    expect(reloaded.getState().reflectionCount).toBe(mem.getState().reflectionCount);
    expect(reloaded.getState().reflectionSummary).toBe(
      mem.getState().reflectionSummary
    );
    expect(reloaded.getState().totalObservedMessages).toBe(3);

    // Path traversal guard on sessionId
    expect(() => new ObservationalMemory('../escape')).toThrow(/Invalid observational sessionId/);
  });

  it('Reflector directly condenses redundant observations within token budget', async () => {
    const reflector = new Reflector({ maxSummaryTokens: 120, retainTailCount: 1 });
    const out = await reflector.reflect('', [
      {
        id: 'o1',
        timestamp: '2026-12-23T10:00:00.000Z',
        priority: 'high',
        summary: 'Decided to use node-sqlite3-wasm for FTS5.',
      },
      {
        id: 'o2',
        timestamp: '2026-12-23T10:01:00.000Z',
        priority: 'high',
        summary: 'Decided to use node-sqlite3-wasm for FTS5.', // duplicate
      },
      {
        id: 'o3',
        timestamp: '2026-12-23T10:02:00.000Z',
        priority: 'low',
        summary: 'Checked current working directory.',
      },
      {
        id: 'o4',
        timestamp: '2026-12-23T10:03:00.000Z',
        priority: 'medium',
        summary: 'Tests are passing cleanly.',
      },
    ]);

    expect(out.retainedObservations).toHaveLength(1);
    expect(out.retainedObservations[0].id).toBe('o4');
    // Duplicate collapsed and low-priority noise dropped
    const matches = out.reflectionSummary.match(/node-sqlite3-wasm/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(out.reflectionSummary).not.toContain('Checked current working directory');
  });

  it('classifies Chinese strict rules (禁止/一律用) as high priority and never promotes medium reflection items to high on Reflection #2', async () => {
    const observer = new Observer({
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    });
    const observed = await observer.observe([
      {
        id: 'zh-rule',
        role: 'user',
        timestamp: '2026-12-23T11:30:00.000Z',
        content: '以后所有数据库事务一律用 withTransaction() 封装，禁止手动 client.connect()！',
      },
    ]);
    expect(observed).toHaveLength(1);
    expect(observed[0].priority).toBe('high');
    expect(observed[0].category).toBe('preference');

    // Reflection #1 produces both high and medium sections; Reflection #2 under tight budget
    // must keep medium chatter in medium and prioritize new high-priority root causes!
    const reflector = new Reflector({ maxSummaryTokens: 90, retainTailCount: 0 });
    const firstReflection = [
      '### Key Decisions, Rules & Lessons',
      '- [2026-12-23] Adopted strict TypeScript across all packages.',
      '',
      '### Session Context & Outcomes',
      '- [2026-12-23] User: 哇，idle_in_transaction 居然有 87 个？',
      '- [2026-12-23] User: 正在检查 pg_stat_activity 输出和连接池监控面板。',
    ].join('\n');

    const second = await reflector.reflect(firstReflection, [
      {
        id: 'new-root-cause',
        timestamp: '2026-12-23T11:45:00.000Z',
        priority: 'high',
        category: 'lesson',
        summary: 'Root cause: leaked client.connect() without release() exhausted pg pool.',
      },
    ]);

    const highSection = second.reflectionSummary.split('### Session Context & Outcomes')[0];
    expect(highSection).toContain('Root cause: leaked client.connect()');
    expect(highSection).toContain('Adopted strict TypeScript');
    expect(highSection).not.toContain('idle_in_transaction 居然有 87 个');
  });

  it('enforces MEMLOOM_ZERO_TOKEN_MODE=1 with zero LLM fetch calls in Observer and Reflector', async () => {
    const prevZero = process.env.MEMLOOM_ZERO_TOKEN_MODE;
    process.env.MEMLOOM_ZERO_TOKEN_MODE = '1';
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('fetch MUST NOT be called in MEMLOOM_ZERO_TOKEN_MODE=1');
    };

    try {
      for (const llm of [
        { provider: 'openai' as const, apiKey: 'sk-test-dummy' },
        {
          provider: 'ollama' as const,
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
        },
      ]) {
        const observer = new Observer({
          llm,
          fetchImpl: spyFetch,
          now: () => new Date('2026-12-23T12:00:00.000Z'),
        });
        const obs = await observer.observe([
          { role: 'assistant', content: 'Root cause: stale DNS cache caused 502 errors.' },
        ]);
        expect(obs.length).toBeGreaterThanOrEqual(1);
        expect(obs[0]!.priority).toBe('high');

        const reflector = new Reflector({
          llm,
          fetchImpl: spyFetch,
          retainTailCount: 0,
        });
        const ref = await reflector.reflect('', obs);
        expect(ref.reflectionSummary).toContain('stale DNS cache');
      }
      expect(fetchCalls).toBe(0);
    } finally {
      if (prevZero === undefined) {
        delete process.env.MEMLOOM_ZERO_TOKEN_MODE;
      } else {
        process.env.MEMLOOM_ZERO_TOKEN_MODE = prevZero;
      }
    }
  });

  it('recovers cleanly from corrupted/malformed observation files, serializes concurrent addMessage calls, and bounds LLM reflection tokens', async () => {
    const vaultDir = await makeTempDir('corrupt-recovery');
    const obsDir = path.join(vaultDir, '.memloom', 'observations');
    await fs.mkdir(obsDir, { recursive: true });

    // 1. Truncated/corrupt JSON file recovers cleanly to empty state
    await fs.writeFile(path.join(obsDir, 'corrupt-sess.json'), '{not-valid-json', 'utf8');
    const recovered = await ObservationalMemory.loadFromVault(vaultDir, 'corrupt-sess');
    expect(recovered.getState().observations).toEqual([]);
    expect(recovered.getState().recentMessages).toEqual([]);

    // 2. Malformed element fields inside valid JSON are sanitized safely
    await fs.writeFile(
      path.join(obsDir, 'malformed-items.json'),
      JSON.stringify({
        sessionId: 'malformed-items',
        reflectionSummary: 'Valid summary',
        observations: [
          null,
          { summary: 'Good observation without timestamp or priority' },
          { summary: '' },
        ],
        recentMessages: [null, { role: 'bogus', content: 'skip' }, { role: 'user', content: 'kept' }],
      }),
      'utf8'
    );
    const sanitized = await ObservationalMemory.loadFromVault(vaultDir, 'malformed-items');
    expect(sanitized.getState().observations).toHaveLength(1);
    expect(sanitized.getState().recentMessages).toHaveLength(1);
    expect(sanitized.buildStablePrefix()).toContain('Good observation without timestamp');

    // 3. Concurrent addMessage calls serialize without losing messages under async Observer
    const slowObserver = new Observer({
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    });
    const origObserve = slowObserver.observe.bind(slowObserver);
    slowObserver.observe = async (msgs) => {
      await new Promise((r) => setTimeout(r, 15));
      return origObserve(msgs);
    };
    const concurrentMem = new ObservationalMemory('concurrent-sess', {
      observeThresholdTokens: Number.NaN, // NaN guard falls back cleanly to 1200
      keepRecentMessages: 1,
      observer: slowObserver,
    });
    const customConcurrent = new ObservationalMemory('concurrent-sess-2', {
      observeThresholdTokens: 30,
      keepRecentMessages: 1,
      observer: slowObserver,
    });
    await Promise.all([
      customConcurrent.addMessage({ id: 'c1', role: 'user', content: 'Always enforce TLS 1.3 on ingress gateways across every cluster.' }),
      customConcurrent.addMessage({ id: 'c2', role: 'assistant', content: 'We decided to enable mTLS between payment and ledger services.' }),
      customConcurrent.addMessage({ id: 'c3', role: 'user', content: 'Root cause: expired leaf cert broke webhook delivery overnight.' }),
      customConcurrent.addMessage({ id: 'c4', role: 'assistant', content: 'Fixed cert-manager renewal interval to 15 days before expiry.' }),
    ]);
    const st = customConcurrent.getState();
    expect(st.totalObservedMessages + st.recentMessages.length).toBe(4);
    expect(concurrentMem.getState().recentMessageTokens).toBe(0);

    // 4. Reflector trims verbose LLM reflection summary to maxSummaryTokens budget
    const llmReflector = new Reflector({
      maxSummaryTokens: 45,
      retainTailCount: 0,
      llm: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reflectionSummary: Array.from(
                      { length: 20 },
                      (_, i) => `- Bullet point ${i}: very detailed architecture note covering deployment pipeline and cluster metrics.`
                    ).join('\n'),
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    const prevZero = process.env.MEMLOOM_ZERO_TOKEN_MODE;
    delete process.env.MEMLOOM_ZERO_TOKEN_MODE;
    try {
      const refOut = await llmReflector.reflect('', [
        { id: 'r1', timestamp: '2026-12-23T10:00:00.000Z', priority: 'high', summary: 'Decision A' },
      ]);
      expect(estimateTokens(refOut.reflectionSummary)).toBeLessThanOrEqual(45);
    } finally {
      if (prevZero !== undefined) process.env.MEMLOOM_ZERO_TOKEN_MODE = prevZero;
    }

    // 5. Fullwidth CJK punctuation token count
    expect(estimateTokens('，。、：；！？')).toBe(7);
  });
});
