import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AutoLocalEmbeddingProvider,
  HashLocalEmbeddingProvider,
  clearLocalOllamaAutoDetectCache,
  createEmbeddingProvider,
  detectLocalOllamaEmbedding,
} from '../src/index/embeddings.js';
import {
  createEmbeddingProviderFromConfig,
  inspectEmbeddingProvider,
} from '../src/index/embedding-presets.js';
import {
  DEFAULT_DOMAIN_BUCKETS,
  assignTopicClusters,
  buildKnowledgeGraph,
  compileDomainBucketRules,
} from '../src/index/graph.js';
import { prefetchMemories } from '../src/index/prefetch.js';
import {
  applyMmrDiversification,
  executeHybridSearch,
} from '../src/index/search.js';
import { findSimilarMemories } from '../src/index/similarity.js';
import {
  MEMLOOM_APP_RESOURCE_URI,
  attachMcpDaemonIfEnabled,
  createMemLoomMcpServer,
} from '../src/mcp/server.js';
import { MemLoomEngine } from '../src/service.js';
import type { MemoryEntry } from '../src/types.js';

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-w2-rgm-'));
  clearLocalOllamaAutoDetectCache();
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

function parseMcpJson<T = Record<string, any>>(res: any): T {
  expect(res?.isError).not.toBe(true);
  const text = res?.content?.[0]?.text ?? '{}';
  return JSON.parse(text) as T;
}

describe('Wave 2 Retrieval Upgrade — Zero-Body Scan, 1-Hop Graph RRF, MMR & Dual-Threshold Abstention', () => {
  it('scans via listMemoryMeta + getCompactVectorMatrix (zero full-body listEntries/getVectors scans) in search & similarity', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'zero-body-vault'),
    });
    await engine.init();

    try {
      await engine.save({
        id: 'mem-pg-pool',
        title: 'PgBouncer Transaction Pooling Guide',
        content: 'Configure max_prepared_statements = 200 in pgbouncer.ini for Prisma.',
        type: 'postmortem',
        verbatim: true,
        scope: 'project:alpha',
        tags: ['postgresql', 'pgbouncer'],
        anchors: ['max_prepared_statements = 200'],
      });
      await engine.save({
        id: 'mem-k8s-oom',
        title: 'Kubernetes GOMEMLIMIT Rule',
        content: 'Set GOMEMLIMIT=3200MiB on 4GiB Go pods to prevent cgroup OOM kills.',
        type: 'rule',
        scope: 'global',
        tags: ['kubernetes', 'golang'],
        anchors: ['GOMEMLIMIT=3200MiB'],
      });

      const store = engine.index.getStore();
      const provider = engine.index.getEmbeddingProvider();

      const listEntriesSpy = vi.spyOn(store, 'listEntries');
      const getVectorsSpy = vi.spyOn(store, 'getVectors');
      const listMetaSpy = vi.spyOn(store, 'listMemoryMeta');
      const compactMatrixSpy = vi.spyOn(store, 'getCompactVectorMatrix');

      const searchHits = await executeHybridSearch(store, provider, {
        query: 'PgBouncer max_prepared_statements',
        scope: 'project:alpha',
      });
      expect(searchHits.length).toBeGreaterThanOrEqual(1);
      expect(searchHits[0]!.entry.id).toBe('mem-pg-pool');
      expect(listEntriesSpy).not.toHaveBeenCalled();
      expect(getVectorsSpy).not.toHaveBeenCalled();
      expect(listMetaSpy).toHaveBeenCalledTimes(1);
      expect(compactMatrixSpy).toHaveBeenCalledTimes(1);

      const similarHits = await findSimilarMemories(store, provider, {
        title: 'PgBouncer pooling configuration',
        content: 'Set max_prepared_statements = 200 for Prisma transaction pooling.',
        scope: 'project:alpha',
      });
      expect(similarHits.length).toBeGreaterThanOrEqual(1);
      expect(similarHits[0]!.entry.id).toBe('mem-pg-pool');
      expect(listEntriesSpy).not.toHaveBeenCalled();
      expect(getVectorsSpy).not.toHaveBeenCalled();
      expect(listMetaSpy).toHaveBeenCalledTimes(2);
      expect(compactMatrixSpy).toHaveBeenCalledTimes(2);
    } finally {
      engine.close();
    }
  });

  it('expands 1-hop wikilink & shared_anchor neighbors via position-aware RRF while protecting Top-1 exact hits and scope/asOf isolation', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'graph-rrf-vault'),
      now: () => new Date('2026-06-15T12:00:00.000Z'),
    });
    await engine.init();

    try {
      // Direct seed memory referencing [[companion-fix]] via wikilink
      await engine.save({
        id: 'seed-service-alpha',
        title: 'Service Zephyr 504 Timeout Runbook',
        content:
          'When Service Zephyr returns 504 errors during traffic spikes, inspect upstream bottleneck documented in [[companion-fix]].',
        type: 'fact',
        scope: 'project:alpha',
        tags: ['zephyr'],
        anchors: ['Service-Zephyr-504'],
      });

      // 1-hop companion with ZERO lexical overlap with "Service Zephyr 504"
      await engine.save({
        id: 'companion-fix',
        title: 'Adjust Worker Concurrency Parameter',
        content:
          'Raise THREAD_CAP=256 in runtime.toml to eliminate queuing delays under burst load.',
        type: 'postmortem',
        verbatim: true,
        scope: 'project:alpha',
        tags: ['tuning'],
        anchors: ['THREAD_CAP=256'],
      });

      // Out-of-scope linked node MUST be blocked by strictScope
      await engine.save({
        id: 'secret-beta-link',
        title: 'Project Beta Secret Endpoint',
        content: 'Linked via shared anchor Service-Zephyr-504 in another project.',
        type: 'fact',
        scope: 'project:beta',
        tags: ['beta'],
        anchors: ['Service-Zephyr-504'],
      });

      const hits = await engine.search({
        query: 'Service-Zephyr-504 timeout',
        scope: 'project:alpha',
        strictScope: true,
        limit: 5,
      });

      const ids = hits.map((h) => h.entry.id);
      // Direct exact anchor seed stays protected at Rank #1
      expect(ids[0]).toBe('seed-service-alpha');
      // 1-hop wikilink companion is pulled into Top-5 even with 0 shared query terms
      expect(ids).toContain('companion-fix');
      // Out-of-scope shared_anchor neighbor is strictly excluded
      expect(ids).not.toContain('secret-beta-link');
    } finally {
      engine.close();
    }
  });

  it('diversifies Top-K results with MMR so near-duplicate memories do not crowd out distinct relevant hits', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'mmr-vault'),
    });
    await engine.init();

    try {
      // Seed 3 near-duplicate Redis timeout notes + 1 distinct Redis sentinel note
      await engine.save({
        id: 'redis-dup-1',
        title: 'Redis Connection Timeout Tuning v1',
        content: 'Configure Redis socket connectTimeout=5000ms and commandTimeout=3000ms for cluster stability.',
        type: 'lesson',
        scope: 'global',
        tags: ['redis', 'timeout'],
      });
      await engine.save({
        id: 'redis-dup-2',
        title: 'Redis Connection Timeout Tuning v2',
        content: 'Configure Redis socket connectTimeout=5000ms and commandTimeout=3000ms for cluster stability.',
        type: 'lesson',
        scope: 'global',
        tags: ['redis', 'timeout'],
      });
      await engine.save({
        id: 'redis-dup-3',
        title: 'Redis Connection Timeout Tuning v3',
        content: 'Configure Redis socket connectTimeout=5000ms and commandTimeout=3000ms for cluster stability.',
        type: 'lesson',
        scope: 'global',
        tags: ['redis', 'timeout'],
      });
      await engine.save({
        id: 'redis-sentinel-distinct',
        title: 'Redis Sentinel Master Election Failover Playbook',
        content: 'Configure reconnectOnError for READONLY replica errors after Redis failover and timeout recovery.',
        type: 'postmortem',
        scope: 'global',
        tags: ['redis', 'sentinel', 'failover'],
      });

      const store = engine.index.getStore();
      const provider = engine.index.getEmbeddingProvider();

      const noMmr = await executeHybridSearch(
        store,
        provider,
        { query: 'Redis timeout', limit: 3 },
        { config: { mmrLambda: 1.0 } }
      );
      const withMmr = await executeHybridSearch(
        store,
        provider,
        { query: 'Redis timeout', limit: 3 },
        { config: { mmrLambda: 0.55 } }
      );

      // Rank #1 is preserved across both
      expect(withMmr[0]!.entry.id).toBe(noMmr[0]!.entry.id);
      // With MMR enabled, the distinct sentinel playbook makes Top-3 instead of 3 near-identical clones
      expect(withMmr.map((r) => r.entry.id)).toContain('redis-sentinel-distinct');
      expect(applyMmrDiversification(noMmr, 3, 1.0).map((r) => r.entry.id)).toEqual(
        noMmr.map((r) => r.entry.id)
      );
    } finally {
      engine.close();
    }
  });

  it('enforces dual-threshold abstention on chitchat and chess rules while preserving short anchor prefetch', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'abstain-vault'),
    });
    await engine.init();

    try {
      await engine.save({
        id: 'rule-bastion-ssh',
        title: 'Production Bastion SSH Rule',
        content: 'Connect to bastion.prod.internal using hardware FIDO2 ed25519-sk SSH keys.',
        type: 'rule',
        scope: 'global',
        tags: ['ssh', 'bastion'],
        anchors: ['bastion.prod.internal', 'ed25519-sk'],
        trustLevel: 'verified',
      });

      const store = engine.index.getStore();
      const provider = engine.index.getEmbeddingProvider();

      // Abstain on chess rules false-positive probe and pure chitchat
      const chessPf = await prefetchMemories(store, provider, {
        query: 'Explain the rules of castling and en passant in chess.',
        sessionId: 'sess-chess',
      });
      expect(chessPf.injected).toHaveLength(0);
      expect(chessPf.estimatedTokens).toBe(0);

      const chatPf = await prefetchMemories(store, provider, {
        query: 'Hello, how are you doing today?',
        sessionId: 'sess-chat',
      });
      expect(chatPf.injected).toHaveLength(0);

      // Short anchor query MUST pass prefetch cleanly
      const sshPf = await prefetchMemories(store, provider, {
        query: 'How should we SSH into bastion.prod.internal?',
        sessionId: 'sess-ssh',
      });
      expect(sshPf.injected.map((i) => i.id)).toContain('rule-bastion-ssh');
    } finally {
      engine.close();
    }
  });
});

describe('Wave 2 Local Ollama Auto-Detection (<=400ms, cached, graceful fallback)', () => {
  it('auto-detects local Ollama bge-m3 and routes AutoLocalEmbeddingProvider to Ollama', async () => {
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({
            models: [{ name: 'llama3.2:latest' }, { name: 'bge-m3:latest' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/v1/embeddings')) {
        return new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0.6, 0.8, 0.0, 0.0] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    });

    const det = await detectLocalOllamaEmbedding({
      endpoint: 'http://127.0.0.1:11434',
      timeoutMs: 350,
      fetchImpl: mockFetch,
    });
    expect(det.available).toBe(true);
    expect(det.model).toBe('bge-m3:latest');
    expect(det.preset).toBe('ollama-bge-m3');
    expect(det.dimensions).toBe(1024);

    const provider = createEmbeddingProvider(
      { provider: 'auto', baseUrl: 'http://127.0.0.1:11434' },
      { fetchImpl: mockFetch }
    );
    expect(provider).toBeInstanceOf(AutoLocalEmbeddingProvider);
    const [vec] = await provider.embed(['bilingual semantic search']);
    expect(vec).toHaveLength(4);
    expect(provider.name).toBe('ollama');
    expect(inspectEmbeddingProvider(provider).provider).toBe('ollama');
  });

  it('gracefully falls back to zero-dep hash-local with zero errors when Ollama is offline or non-localhost', async () => {
    // Non-localhost SSRF refusal
    const ssrf = await detectLocalOllamaEmbedding({
      endpoint: 'https://evil.example:11434',
      timeoutMs: 300,
    });
    expect(ssrf.available).toBe(false);
    expect(ssrf.error).toMatch(/non-localhost/i);

    // Offline localhost server -> zero throw, falls back cleanly to 256d hash-local
    const offlineFetch: typeof fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    });

    const start = performance.now();
    const det = await detectLocalOllamaEmbedding({
      endpoint: 'http://127.0.0.1:11434',
      timeoutMs: 350,
      fetchImpl: offlineFetch,
    });
    const elapsed = performance.now() - start;
    expect(det.available).toBe(false);
    expect(elapsed).toBeLessThan(400);

    const autoProvider = createEmbeddingProviderFromConfig(
      { provider: 'auto', baseUrl: 'http://127.0.0.1:11434' },
      { fetchImpl: offlineFetch }
    );
    const vec = await autoProvider.embedQuery!('offline zero-dep test');
    expect(vec).toHaveLength(256);
    expect(autoProvider.name).toBe('local');
    const localRef = new HashLocalEmbeddingProvider({ dimensions: 256 });
    expect(vec).toEqual(localRef.embedOneSync('offline zero-dep test'));
  });
});

describe('Wave 2 Graph Externalization & Persisted Schema v4 Edges', () => {
  it('removes hardcoded personal patterns from DEFAULT_DOMAIN_BUCKETS and accepts custom domainBuckets via options/config', () => {
    const serialized = JSON.stringify(
      DEFAULT_DOMAIN_BUCKETS.map((b) => ({
        id: b.id,
        label: b.label,
        subtitle: b.subtitle,
        strong: b.strongPatterns.map((r) => r.source),
        soft: b.softPatterns.map((r) => r.source),
      }))
    ).toLowerCase();

    for (const personalTerm of [
      'blackhole',
      'whisper',
      'veo',
      'google flow',
      'qwen3',
      'feishu',
      'raycast',
      'karabiner',
      'open_memloom',
      'app_bootstrap',
      'node-sqlite3-wasm',
    ]) {
      expect(serialized).not.toContain(personalTerm);
    }

    // Custom buckets compiled safely (including invalid regex fallback)
    const compiled = compileDomainBucketRules([
      {
        id: 'topic:finops',
        label: 'FinOps & Billing',
        strongPatterns: ['\\bstripe\\b', '[unclosed-regex'],
      },
      {
        id: 'topic:secops',
        label: 'SecOps & IAM',
        strongPatterns: ['\\biam\\b', '\\bkms\\b'],
      },
    ]);
    expect(compiled).toHaveLength(2);

    const mk = (id: string, title: string, content: string): MemoryEntry => ({
      id,
      title,
      content,
      type: 'fact',
      scope: 'global',
      tags: [],
      status: 'active',
      confidence: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      accessCount: 0,
      filePath: `memories/${id}.md`,
    });

    const entries: MemoryEntry[] = [
      mk('f1', 'Stripe Billing', 'Stripe invoice webhooks'),
      mk('f2', 'Stripe Payouts', 'Stripe payout settlement'),
      mk('f3', 'Stripe Disputes', 'Stripe dispute workflow'),
      mk('s1', 'AWS IAM Policy', 'IAM least privilege roles'),
      mk('s2', 'KMS Key Rotation', 'KMS annual key rotation'),
      mk('s3', 'IAM Federation', 'IAM OIDC federation'),
    ];

    const viaConfig = assignTopicClusters(entries, {
      config: {
        graph: {
          domainBuckets: [
            { id: 'topic:finops', label: 'FinOps', strongPatterns: ['\\bstripe\\b'] },
            { id: 'topic:secops', label: 'SecOps', strongPatterns: ['\\biam\\b|\\bkms\\b'] },
          ],
        },
      },
    });
    expect(viaConfig.autoClustered).toBe(true);
    expect(viaConfig.byEntryId.get('f1')?.id).toBe('topic:finops');
    expect(viaConfig.byEntryId.get('s1')?.id).toBe('topic:secops');
  });

  it('incorporates persisted Schema v4 memory_edges (shared_anchor) into buildKnowledgeGraph', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'persisted-edges-vault'),
      embeddingProvider: {
        name: 'none',
        dimensions: 0,
        async embed(texts) {
          return texts.map(() => []);
        },
      },
    });
    await engine.init();

    try {
      // Two memories with NO markdown links and NO embeddings, linked ONLY via persisted shared_anchor edge
      await engine.save({
        id: 'incident-a',
        title: 'API Gateway Crash',
        content: 'Observed ERR_POOL_SATURATED during peak traffic.',
        type: 'postmortem',
        verbatim: true,
        scope: 'project:edge',
        anchors: ['ERR_POOL_SATURATED'],
      });
      await engine.save({
        id: 'runbook-b',
        title: 'Pool Recovery Runbook',
        content: 'Mitigation steps whenever ERR_POOL_SATURATED triggers.',
        type: 'lesson',
        scope: 'project:edge',
        anchors: ['ERR_POOL_SATURATED'],
      });

      const store = engine.index.getStore();
      const graph = buildKnowledgeGraph(store, { includeHubs: false });

      const sharedAnchorEdge = graph.edges.find(
        (e) =>
          e.kind === 'link' &&
          e.label === 'shared_anchor' &&
          ((e.source === 'incident-a' && e.target === 'runbook-b') ||
            (e.source === 'runbook-b' && e.target === 'incident-a'))
      );
      expect(sharedAnchorEdge).toBeDefined();

      // Ego-graph around incident-a traverses the persisted shared_anchor edge cleanly
      const ego = buildKnowledgeGraph(store, {
        focusId: 'incident-a',
        depth: 1,
        includeHubs: false,
      });
      expect(ego.nodes.map((n) => n.id).sort()).toEqual(['incident-a', 'runbook-b']);
    } finally {
      engine.close();
    }
  });
});

describe('Wave 2 Split MCP Server — New Model Tools (memory_timeline, memory_flag_review) & Daemon Hook', () => {
  it('exposes all 51 tools (17 model + 34 app-only) & 4 resources, and runs memory_timeline + memory_flag_review E2E', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'mcp-new-tools-vault'),
    });
    await engine.init();

    const mcpServer = createMemLoomMcpServer(engine);
    const client = new Client(
      { name: 'memloom-w2-test-client', version: '0.8.0' },
      { capabilities: {} }
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBe(51);

      const modelTools = tools
        .filter((t) => {
          const vis = (t._meta as any)?.ui?.visibility as string[] | undefined;
          return !vis || vis.includes('model');
        })
        .map((t) => t.name);
      expect(modelTools.length).toBe(17);
      expect(modelTools).toContain('memory_timeline');
      expect(modelTools).toContain('memory_flag_review');

      const appTools = tools.filter((t) => t.name.startsWith('app_'));
      expect(appTools.length).toBe(34);

      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual([
        'memloom://inbox',
        'memloom://memory-md',
        'memloom://ops-index',
        'memloom://stats',
        MEMLOOM_APP_RESOURCE_URI,
      ]);

      // Seed 3 chronological memories in the same scope
      await engine.save({
        id: 'tl-1',
        title: 'Timeline Event 1',
        content: 'First deployment step.',
        type: 'fact',
        scope: 'project:alpha',
        validFrom: '2026-01-10T00:00:00.000Z',
      });
      await engine.save({
        id: 'tl-2',
        title: 'Timeline Event 2',
        content: 'Second deployment incident.',
        type: 'postmortem',
        verbatim: true,
        scope: 'project:alpha',
        validFrom: '2026-02-10T00:00:00.000Z',
      });
      await engine.save({
        id: 'tl-3',
        title: 'Timeline Event 3',
        content: 'Third follow-up hardening rule.',
        type: 'rule',
        scope: 'project:alpha',
        validFrom: '2026-03-10T00:00:00.000Z',
      });
      await engine.save({
        id: 'tl-other-scope',
        title: 'Unrelated Beta Event',
        content: 'Other project event.',
        type: 'fact',
        scope: 'project:beta',
        validFrom: '2026-02-15T00:00:00.000Z',
      });

      // 1. memory_timeline returns chronological neighborhood in the same scope
      const tlRes = parseMcpJson<{
        target: { id: string };
        before: Array<{ id: string }>;
        after: Array<{ id: string }>;
        timeline: Array<{ id: string }>;
      }>(
        await client.callTool({
          name: 'memory_timeline',
          arguments: { id: 'tl-2', before: 2, after: 2 },
        })
      );
      expect(tlRes.target.id).toBe('tl-2');
      expect(tlRes.before.map((m) => m.id)).toEqual(['tl-1']);
      expect(tlRes.after.map((m) => m.id)).toEqual(['tl-3']);
      expect(tlRes.timeline.map((m) => m.id)).toEqual(['tl-1', 'tl-2', 'tl-3']);

      // Missing ID returns isError cleanly
      const missingTl = (await client.callTool({
        name: 'memory_timeline',
        arguments: { id: 'does-not-exist' },
      })) as any;
      expect(missingTl.isError).toBe(true);

      // 2. memory_flag_review flags non-destructively for offline Dream repair
      const flagRes = parseMcpJson<{
        ok: boolean;
        flagged: boolean;
        memory: MemoryEntry;
      }>(
        await client.callTool({
          name: 'memory_flag_review',
          arguments: {
            id: 'tl-2',
            reason: 'Superseded by newer PgBouncer pool config in prod',
          },
        })
      );
      expect(flagRes.ok).toBe(true);
      expect(flagRes.flagged).toBe(true);
      expect(flagRes.memory.needsReview).toBe(true);
      expect(flagRes.memory.reviewReason).toContain('PgBouncer');
      expect(flagRes.memory.status).toBe('active');
      expect(flagRes.memory.content).toBe('Second deployment incident.');

      // Persisted & visible in memory_stats health watermark
      const statsRes = parseMcpJson<{ health: { needsReviewCount: number } }>(
        await client.callTool({ name: 'memory_stats', arguments: {} })
      );
      expect(statsRes.health.needsReviewCount).toBeGreaterThanOrEqual(1);
    } finally {
      await client.close();
      await mcpServer.close();
      engine.close();
    }
  });

  it('cleanly attaches and stops MemLoomDaemonServer only when enabled via option/env', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'mcp-daemon-attach-vault'),
    });
    await engine.init();

    try {
      // Disabled by default -> no daemon started
      const disabledInfo = await attachMcpDaemonIfEnabled(engine, {
        enableDaemon: false,
      });
      expect(disabledInfo).toBeNull();
      expect(engine.daemonInfo).toBeNull();

      // Enabled explicitly -> starts local IPC daemon cleanly
      const enabledInfo = await attachMcpDaemonIfEnabled(engine, {
        enableDaemon: true,
        daemonOptions: { transport: 'tcp', watchVault: false },
      });
      expect(enabledInfo).not.toBeNull();
      expect(enabledInfo!.transport).toBe('tcp');
      expect(enabledInfo!.port).toBeGreaterThan(0);
      expect(engine.daemonInfo).not.toBeNull();

      await engine.stopDaemon();
      expect(engine.daemonInfo).toBeNull();
    } finally {
      await engine.stopDaemon();
      engine.close();
    }
  });
});
