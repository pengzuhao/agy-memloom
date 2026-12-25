import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assignTopicClusters, extractInternalLinkTargets } from '../src/index/graph.js';
import { createMemLoomMcpServer } from '../src/mcp/server.js';
import type { AppGraphPayload } from '../src/mcp-app/types.js';
import { MemLoomEngine } from '../src/service.js';
import type { EmbeddingProvider, MemoryEntry } from '../src/types.js';

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-graph-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

/** Deterministic topic-based embedding provider for predictable semantic edge tests. */
class TopicEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'local';
  readonly dimensions = 4;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const lower = text.toLowerCase();
      if (lower.includes('kubernetes') || lower.includes('k8s') || lower.includes('pod')) {
        return [0.98, 0.15, 0.05, 0.0];
      }
      if (lower.includes('postgres') || lower.includes('pgbouncer') || lower.includes('sql')) {
        return [0.05, 0.98, 0.15, 0.0];
      }
      if (lower.includes('clique-topic')) {
        return [0.0, 0.0, 0.99, 0.14];
      }
      return [0.0, 0.0, 0.1, 0.99];
    });
  }
}

describe('extractInternalLinkTargets', () => {
  it('extracts markdown internal links, memory: URIs, and wikilinks while ignoring external links and fenced code', () => {
    const content = [
      'See [PG Policy](memories/decision-pg-1234.md#section) and [Source](../sources/guide-中文.md).',
      'Also inspect [Direct](memory:dec_001) and bare memory:lesson_42.',
      'Wikilinks: [[Kubernetes Ingress]] and [[node-sqlite3-wasm|SQLite WASM]].',
      'Ignore [Web](https://example.com/a.md), [XSS](javascript:alert(1)), and [Mail](mailto:a@b.com).',
      '```md',
      '[CodeExample](memories/ignored-in-code.md) [[IgnoredWiki]] memory:ignored_99',
      '```',
    ].join('\n');

    const targets = extractInternalLinkTargets(content);
    expect(targets).toContain('memories/decision-pg-1234.md');
    expect(targets).toContain('sources/guide-中文.md');
    expect(targets).toContain('memory:dec_001');
    expect(targets).toContain('memory:lesson_42');
    expect(targets).toContain('Kubernetes Ingress');
    expect(targets).toContain('node-sqlite3-wasm');
    expect(targets).not.toContain('https://example.com/a.md');
    expect(targets).not.toContain('memories/ignored-in-code.md');
    expect(targets).not.toContain('IgnoredWiki');
    expect(targets).not.toContain('memory:ignored_99');
  });
});

describe('Knowledge Graph Engine (buildKnowledgeGraph & MemLoomEngine.getKnowledgeGraph)', () => {
  it('returns a clean empty graph on an empty vault', async () => {
    const engine = new MemLoomEngine({ vaultPath: path.join(tmpRoot, 'empty-vault') });
    await engine.init();

    try {
      const graph = await engine.getKnowledgeGraph();
      expect(graph).toEqual({
        nodes: [],
        edges: [],
        clusters: [],
        stats: {
          nodeCount: 0,
          memoryNodeCount: 0,
          hubNodeCount: 0,
          totalMemoriesMatching: 0,
          truncated: false,
          edgeCount: 0,
          clusterCount: 0,
          edgeCountsByKind: {
            supersedes: 0,
            link: 0,
            semantic: 0,
            scope: 0,
            tag: 0,
          },
          topHubs: [],
          scopes: {},
        },
      });

      const focusedEmpty = await engine.getKnowledgeGraph({ focusId: 'missing-id', depth: 2 });
      expect(focusedEmpty.nodes).toEqual([]);
      expect(focusedEmpty.edges).toEqual([]);
      expect(focusedEmpty.focus).toEqual({ id: 'missing-id', depth: 2, found: false });
    } finally {
      engine.close();
    }
  });

  it('builds supersedes, explicit markdown/wikilink, semantic similarity, and scope/tag cluster edges', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'rich-vault'),
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    await engine.init();

    try {
      // 1. Base memory + superseded successor (evolution lineage)
      const oldPg = (
        await engine.save({
          id: 'dec-pg-v1',
          title: 'Use Direct Postgres Connections',
          content: 'Initial Postgres decision using direct TCP pools.',
          type: 'decision',
          scope: 'project:infra',
          tags: ['postgres', 'database'],
        })
      ).entry;

      const sup = await engine.supersede({
        oldId: oldPg.id,
        reason: 'Switched to PgBouncer transaction pooling',
        replacement: {
          id: 'dec-pg-v2',
          title: 'Use PgBouncer Transaction Pooling',
          content: 'Updated Postgres architecture with PgBouncer transaction pooling.',
          type: 'decision',
          scope: 'project:infra',
          tags: ['postgres', 'database'],
        },
      });
      const newPg = sup.newEntry;

      // 2. Semantic neighbor (K8s) + explicit markdown link & wikilink to Postgres decision
      const k8sA = (
        await engine.save({
          id: 'lesson-k8s-oom',
          title: 'Kubernetes Pod OOMKill Postmortem',
          content: `Pod memory limits triggered OOMKill. Related DB tuning: [PgBouncer](${newPg.filePath}) and [[Use PgBouncer Transaction Pooling|PG v2]].`,
          type: 'lesson',
          scope: 'project:infra',
          tags: ['k8s', 'database'],
        })
      ).entry;

      const k8sB = (
        await engine.save({
          id: 'fact-k8s-probes',
          title: 'Kubernetes Readiness Probe Timeout',
          content: 'Configure Kubernetes pod readiness probe timeout >= 5s. See memory:lesson-k8s-oom.',
          type: 'fact',
          scope: 'project:ops',
          tags: ['k8s', 'reliability'],
        })
      ).entry;

      // 3. Inbox entry (excluded by default, included with includeInbox)
      const inboxItem = (
        await engine.save({
          id: 'inbox-note-1',
          title: 'Pending Architecture Idea',
          content: 'Draft note waiting for review.',
          type: 'note',
          scope: 'global',
          status: 'inbox',
          tags: ['draft'],
        })
      ).entry;

      // Default graph excludes superseded & inbox
      const defaultGraph = await engine.getKnowledgeGraph({ minSimilarity: 0.8 });
      const defaultMemIds = defaultGraph.nodes
        .filter((n) => n.kind === 'memory')
        .map((n) => n.id);
      expect(defaultMemIds).toContain(newPg.id);
      expect(defaultMemIds).toContain(k8sA.id);
      expect(defaultMemIds).toContain(k8sB.id);
      expect(defaultMemIds).not.toContain(oldPg.id);
      expect(defaultMemIds).not.toContain(inboxItem.id);

      // Full graph including superseded & inbox
      const fullGraph = await engine.getKnowledgeGraph({
        includeSuperseded: true,
        includeInbox: true,
        includeHubs: true,
        minSimilarity: 0.8,
      });

      // Verify supersedes edge (directed new -> old, deduplicated to 1 edge)
      const supersedesEdges = fullGraph.edges.filter((e) => e.kind === 'supersedes');
      expect(supersedesEdges).toHaveLength(1);
      expect(supersedesEdges[0]).toMatchObject({
        source: newPg.id,
        target: oldPg.id,
        directed: true,
      });

      // Verify evolutionChains ("old experience -> new decision") on both full and default graphs
      expect(fullGraph.evolutionChains).toContainEqual(
        expect.objectContaining({
          fromId: oldPg.id,
          fromTitle: oldPg.title,
          toId: newPg.id,
          toTitle: newPg.title,
          cluster: 'project:infra',
        })
      );
      expect(defaultGraph.evolutionChains).toContainEqual(
        expect.objectContaining({
          fromId: oldPg.id,
          toId: newPg.id,
        })
      );

      // Verify explicit links (markdown path + wikilink deduplicated; memory:<id> resolved)
      const linkEdges = fullGraph.edges.filter((e) => e.kind === 'link');
      expect(linkEdges).toContainEqual(
        expect.objectContaining({ source: k8sA.id, target: newPg.id, directed: true })
      );
      expect(linkEdges).toContainEqual(
        expect.objectContaining({ source: k8sB.id, target: k8sA.id, directed: true })
      );
      // Duplicate link (both markdown path and wikilink from k8sA -> newPg) must be deduplicated
      expect(
        linkEdges.filter((e) => e.source === k8sA.id && e.target === newPg.id)
      ).toHaveLength(1);

      // Verify semantic similarity edges (k8sA <-> k8sB and oldPg <-> newPg)
      const semanticEdges = fullGraph.edges.filter((e) => e.kind === 'semantic');
      expect(
        semanticEdges.some(
          (e) =>
            (e.source === k8sA.id && e.target === k8sB.id) ||
            (e.source === k8sB.id && e.target === k8sA.id)
        )
      ).toBe(true);
      expect(
        semanticEdges.some(
          (e) =>
            (e.source === oldPg.id && e.target === newPg.id) ||
            (e.source === newPg.id && e.target === oldPg.id)
        )
      ).toBe(true);

      // Verify scope & recurring tag hubs and clusters
      const scopeHubs = fullGraph.nodes.filter((n) => n.kind === 'scope');
      expect(scopeHubs.map((h) => h.id).sort()).toEqual([
        'scope:global',
        'scope:project:infra',
        'scope:project:ops',
      ]);

      const tagHubs = fullGraph.nodes.filter((n) => n.kind === 'tag');
      expect(tagHubs.map((h) => h.id)).toContain('tag:postgres');
      expect(tagHubs.map((h) => h.id)).toContain('tag:k8s');
      expect(tagHubs.map((h) => h.id)).toContain('tag:database');
      // Singleton tag 'draft' or 'reliability' should NOT create clutter hub nodes
      expect(tagHubs.map((h) => h.id)).not.toContain('tag:draft');
      expect(tagHubs.map((h) => h.id)).not.toContain('tag:reliability');

      expect(fullGraph.clusters.length).toBe(3);
      const infraCluster = fullGraph.clusters.find((c) => c.id === 'project:infra');
      expect(infraCluster?.count).toBe(3);
      expect(infraCluster?.hubNodeId).toBe('scope:project:infra');

      // Verify degree & stats invariants
      const nodeIds = new Set(fullGraph.nodes.map((n) => n.id));
      const computedDeg = new Map<string, number>();
      for (const e of fullGraph.edges) {
        expect(nodeIds.has(e.source)).toBe(true);
        expect(nodeIds.has(e.target)).toBe(true);
        computedDeg.set(e.source, (computedDeg.get(e.source) ?? 0) + 1);
        computedDeg.set(e.target, (computedDeg.get(e.target) ?? 0) + 1);
      }
      for (const n of fullGraph.nodes) {
        expect(n.degree).toBe(computedDeg.get(n.id) ?? 0);
      }
      const sumByKind = Object.values(fullGraph.stats.edgeCountsByKind).reduce(
        (acc, v) => acc + v,
        0
      );
      expect(sumByKind).toBe(fullGraph.stats.edgeCount);
      expect(fullGraph.stats.nodeCount).toBe(fullGraph.nodes.length);

      // Verify includeHubs: false emits direct shared-tag edges and zero hub nodes
      const noHubs = await engine.getKnowledgeGraph({
        includeSuperseded: true,
        includeHubs: false,
        minSimilarity: 0.8,
      });
      expect(noHubs.stats.hubNodeCount).toBe(0);
      expect(noHubs.nodes.every((n) => n.kind === 'memory')).toBe(true);
      expect(noHubs.stats.edgeCountsByKind.scope).toBe(0);
      expect(noHubs.stats.edgeCountsByKind.tag).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  it('enforces strict anti-hairball semantic degree capping and maxNodes truncation', async () => {
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'clique-vault'),
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    await engine.init();

    try {
      // Create 10 near-identical memories (cosine similarity = 1.0 between every pair -> 45 possible pairs)
      for (let i = 1; i <= 10; i++) {
        await engine.save({
          id: `clique-${String(i).padStart(2, '0')}`,
          title: `Clique Memory #${i}`,
          content: `Shared clique-topic content block #${i}.`,
          type: 'note',
          scope: 'project:dense',
          tags: ['clique'],
        });
      }

      // Bump accessCount on clique-01 and clique-02 so they rank highest on truncation
      await engine.get('clique-01', { recordAccess: true });
      await engine.get('clique-01', { recordAccess: true });
      await engine.get('clique-02', { recordAccess: true });

      const capped = await engine.getKnowledgeGraph({
        includeHubs: false,
        minSimilarity: 0.5,
        maxSemanticEdgesPerNode: 2,
      });

      const semDeg = new Map<string, number>();
      for (const edge of capped.edges) {
        if (edge.kind === 'semantic') {
          semDeg.set(edge.source, (semDeg.get(edge.source) ?? 0) + 1);
          semDeg.set(edge.target, (semDeg.get(edge.target) ?? 0) + 1);
        }
      }
      expect(capped.stats.edgeCountsByKind.semantic).toBeGreaterThan(0);
      expect(capped.stats.edgeCountsByKind.semantic).toBeLessThanOrEqual(10); // 10 nodes * max 2 / 2
      for (const [, deg] of semDeg) {
        expect(deg).toBeLessThanOrEqual(2);
      }

      // Verify maxNodes truncation prioritizes higher-importance memories
      const truncated = await engine.getKnowledgeGraph({
        includeHubs: false,
        maxNodes: 4,
      });
      expect(truncated.stats.memoryNodeCount).toBe(4);
      expect(truncated.stats.totalMemoriesMatching).toBe(10);
      expect(truncated.stats.truncated).toBe(true);
      const ids = truncated.nodes.map((n) => n.id);
      expect(ids).toContain('clique-01');
      expect(ids).toContain('clique-02');
    } finally {
      engine.close();
    }
  });

  it('builds accurate 1-hop and 2-hop local ego-graphs without exploding through scope hubs', async () => {
    // Use unique orthogonal vectors (dimensions = 0 via Noop) so ONLY explicit links form the chain
    const noopProvider: EmbeddingProvider = {
      name: 'none',
      dimensions: 0,
      async embed(texts) {
        return texts.map(() => []);
      },
    };
    const engine = new MemLoomEngine({
      vaultPath: path.join(tmpRoot, 'ego-vault'),
      embeddingProvider: noopProvider,
    });
    await engine.init();

    try {
      // Chain: node-a -> node-b -> node-c -> node-d, plus unrelated node-z all in SAME scope
      await engine.save({
        id: 'node-d',
        title: 'Node D',
        content: 'Leaf node D.',
        type: 'fact',
        scope: 'project:chain',
      });
      await engine.save({
        id: 'node-c',
        title: 'Node C',
        content: 'Links to memory:node-d.',
        type: 'fact',
        scope: 'project:chain',
      });
      await engine.save({
        id: 'node-b',
        title: 'Node B',
        content: 'Links to memory:node-c.',
        type: 'fact',
        scope: 'project:chain',
      });
      await engine.save({
        id: 'node-a',
        title: 'Node A',
        content: 'Root links to memory:node-b.',
        type: 'decision',
        scope: 'project:chain',
      });
      await engine.save({
        id: 'node-z',
        title: 'Unrelated Node Z',
        content: 'Same scope, zero links to chain.',
        type: 'note',
        scope: 'project:chain',
      });

      // 1-hop around node-a: only {node-a (hop 0), node-b (hop 1)}
      const hop1 = await engine.getKnowledgeGraph({
        focusId: 'node-a',
        depth: 1,
        includeHubs: true,
      });
      expect(hop1.focus).toEqual({ id: 'node-a', depth: 1, found: true });
      const hop1MemIds = hop1.nodes.filter((n) => n.kind === 'memory').map((n) => n.id);
      expect(hop1MemIds.sort()).toEqual(['node-a', 'node-b']);
      expect(hop1.nodes.find((n) => n.id === 'node-a')?.isFocus).toBe(true);
      expect(hop1.nodes.find((n) => n.id === 'node-a')?.hop).toBe(0);
      expect(hop1.nodes.find((n) => n.id === 'node-b')?.hop).toBe(1);

      // 2-hop around node-a: {node-a, node-b, node-c}; excludes node-d and unrelated node-z
      const hop2 = await engine.getKnowledgeGraph({
        focusId: 'node-a',
        depth: 2,
        includeHubs: false,
      });
      const hop2MemIds = hop2.nodes.map((n) => n.id).sort();
      expect(hop2MemIds).toEqual(['node-a', 'node-b', 'node-c']);
      expect(hop2.nodes.find((n) => n.id === 'node-c')?.hop).toBe(2);

      // Focusing a scope hub returns all members of that scope
      const scopeFocus = await engine.getKnowledgeGraph({
        focusId: 'scope:project:chain',
        depth: 1,
        includeHubs: true,
      });
      expect(scopeFocus.focus).toEqual({
        id: 'scope:project:chain',
        depth: 1,
        found: true,
      });
      expect(scopeFocus.stats.memoryNodeCount).toBe(5);
      expect(scopeFocus.nodes.find((n) => n.id === 'scope:project:chain')?.isFocus).toBe(true);
    } finally {
      engine.close();
    }
  });
});

describe('MCP app_get_graph tool & open_memloom graph integration', () => {
  it('registers app_get_graph as app-only, returns structuredContent + JSON content, and supports filters', async () => {
    const vaultDir = path.join(tmpRoot, 'mcp-graph-vault');
    const engine = new MemLoomEngine({
      vaultPath: vaultDir,
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    await engine.init();

    const mcpServer = createMemLoomMcpServer(engine);
    const client = new Client(
      { name: 'memloom-graph-test-client', version: '0.5.0' },
      { capabilities: {} }
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const { tools } = await client.listTools();
      const graphTool = tools.find((t) => t.name === 'app_get_graph');
      expect(graphTool).toBeDefined();
      expect((graphTool?._meta as any)?.ui?.visibility).toEqual(['app']);

      // Seed 3 memories via engine
      const m1 = (
        await engine.save({
          id: 'mem-arch-1',
          title: 'SQLite WASM Choice',
          content: 'Use node-sqlite3-wasm for local Postgres-like SQLite FTS5 indexing.',
          type: 'decision',
          scope: 'project:memloom',
          tags: ['sqlite', 'architecture'],
        })
      ).entry;
      const m2 = (
        await engine.save({
          id: 'mem-arch-2',
          title: 'Knowledge Graph Layout',
          content: `Canvas2D force-directed graph referencing memory:${m1.id}.`,
          type: 'lesson',
          scope: 'project:memloom',
          tags: ['graph', 'architecture'],
        })
      ).entry;
      await engine.save({
        id: 'mem-other-1',
        title: 'Personal Vim Keymap',
        content: 'Map jj to Escape in insert mode.',
        type: 'preference',
        scope: 'personal',
        tags: ['vim'],
      });

      // open_memloom default view is 'memories' and explicitly accepts view: 'graph'
      const openDefault = (await client.callTool({
        name: 'open_memloom',
        arguments: {},
      })) as any;
      expect(openDefault.isError).not.toBe(true);
      expect(openDefault.structuredContent.view).toBe('memories');

      const openExplicit = (await client.callTool({
        name: 'open_memloom',
        arguments: { view: 'graph' },
      })) as any;
      expect(openExplicit.isError).not.toBe(true);
      expect(openExplicit.structuredContent.view).toBe('graph');

      // app_bootstrap includes lightweight graphSummary
      const boot = (await client.callTool({
        name: 'app_bootstrap',
        arguments: { probeOllama: false },
      })) as any;
      expect(boot.isError).not.toBe(true);
      expect(boot.structuredContent.graphSummary).toEqual({
        memoryCount: 3,
        clusterCount: 2,
        scopes: expect.arrayContaining(['project:memloom', 'personal']),
      });

      // app_get_graph round-trip: both structuredContent and JSON content match
      const graphRes = (await client.callTool({
        name: 'app_get_graph',
        arguments: {
          includeHubs: true,
          minSimilarity: 0.7,
        },
      })) as any;
      expect(graphRes.isError).not.toBe(true);
      const structured = graphRes.structuredContent as AppGraphPayload;
      const jsonParsed = JSON.parse(graphRes.content[0].text) as AppGraphPayload;
      expect(jsonParsed).toEqual(structured);

      expect(structured.stats.memoryNodeCount).toBe(3);
      expect(structured.stats.clusterCount).toBe(2);
      expect(structured.edges).toContainEqual(
        expect.objectContaining({
          source: m2.id,
          target: m1.id,
          kind: 'link',
          directed: true,
        })
      );

      // Memory nodes include resolved absFilePath inside vaultDir
      const m1Node = structured.nodes.find((n) => n.id === m1.id);
      expect(m1Node?.absFilePath).toBe(path.resolve(vaultDir, m1.filePath));

      // Filtered app_get_graph by scope & edgeKinds
      const scopedRes = (await client.callTool({
        name: 'app_get_graph',
        arguments: {
          scope: 'project:memloom',
          includeHubs: false,
          edgeKinds: ['link'],
        },
      })) as any;
      expect(scopedRes.isError).not.toBe(true);
      const scoped = scopedRes.structuredContent as AppGraphPayload;
      expect(scoped.stats.memoryNodeCount).toBe(2);
      expect(scoped.stats.hubNodeCount).toBe(0);
      expect(scoped.edges.every((e) => e.kind === 'link')).toBe(true);
    } finally {
      await client.close();
      await mcpServer.close();
      engine.close();
    }
  });
});

describe('assignTopicClusters — Dominant Global Partitioning Alongside Explicit Project Scopes', () => {
  it('partitions a dominant 74-item global bucket into balanced semantic topics while preserving 10 explicit project:* scopes (95-memory vault)', () => {
    const makeMockEntry = (
      id: string,
      title: string,
      content: string,
      scope: string,
      tags: string[],
      type: MemoryEntry['type'] = 'lesson'
    ): MemoryEntry => ({
      id,
      title,
      content,
      type,
      scope,
      tags,
      status: 'active',
      confidence: 0.9,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      accessCount: 1,
      filePath: `memories/${id}.md`,
    });

    const entries: MemoryEntry[] = [];

    // 10 small explicit project:* scopes (21 total items, 1–4 items each)
    const projectCounts = [4, 3, 2, 2, 2, 2, 2, 2, 1, 1];
    projectCounts.forEach((count, pIdx) => {
      const scope = `project:app-${pIdx + 1}`;
      for (let i = 0; i < count; i++) {
        entries.push(
          makeMockEntry(
            `proj-${pIdx + 1}-${i + 1}`,
            `Project App ${pIdx + 1} Note ${i + 1}`,
            `Specific implementation detail for ${scope} item ${i + 1}.`,
            scope,
            [`app-${pIdx + 1}`],
            'decision'
          )
        );
      }
    });

    // 74 global memories spanning cloud-ops, macOS, AI workflow, creative-media, engineering, and memloom
    const domainSeeds: Array<{ count: number; title: (i: number) => string; content: (i: number) => string; tags: string[] }> = [
      {
        count: 15,
        title: (i) => `云原生与网络安全配置 #${i}`,
        content: (i) => `配置 OpenVPN、FRP 内网穿透、Nginx SSL 证书、VPC 防火墙与安全组策略 #${i}，开启包年包月释放保护与 NAS 挂载。`,
        tags: ['ops', 'nginx'],
      },
      {
        count: 13,
        title: (i) => `macOS Swift 与桌面权限排障 #${i}`,
        content: (i) => `解决 macOS TCC 权限弹窗、SwiftUI 程序坞图标、AppleScript 与 POSIX pipe 阻塞问题 #${i}。`,
        tags: ['macos', 'swift'],
      },
      {
        count: 12,
        title: (i) => `AI Agent 多代理工作流技巧 #${i}`,
        content: (i) => `使用 Antigravity subagent、SKILL.md 提示词与飞书周报自动化协作 #${i}。`,
        tags: ['agent', 'workflow'],
      },
      {
        count: 12,
        title: (i) => `音视频生成与语音合成实践 #${i}`,
        content: (i) => `使用 Veo 首尾帧视频生成、Google Flow 分镜、FFmpeg 绿幕抠像与 Qwen3-TTS 配音克隆成片 #${i}。`,
        tags: ['tts', 'ffmpeg'],
      },
      {
        count: 12,
        title: (i) => `TypeScript 工程规范与测试习惯 #${i}`,
        content: (i) => `遵循 Conventional Commit 提交规范、Vitest 契约测试与 pnpm 依赖锁定策略 #${i}。`,
        tags: ['typescript', 'vitest'],
      },
      {
        count: 10,
        title: (i) => `MemLoom 知识库检索调优 #${i}`,
        content: (i) => `优化 MemLoom node-sqlite3-wasm 混合检索、MEMORY.md 索引与知识图谱星团布局 #${i}。`,
        tags: ['memloom', 'sqlite'],
      },
    ];

    let globalIdx = 0;
    for (const seed of domainSeeds) {
      for (let i = 1; i <= seed.count; i++) {
        globalIdx += 1;
        entries.push(
          makeMockEntry(
            `global-${globalIdx}`,
            seed.title(i),
            seed.content(i),
            'global',
            seed.tags,
            globalIdx % 2 === 0 ? 'lesson' : 'decision'
          )
        );
      }
    }

    expect(entries).toHaveLength(95);
    expect(entries.filter((e) => e.scope === 'global')).toHaveLength(74);

    const assignment = assignTopicClusters(entries);
    expect(assignment.autoClustered).toBe(true);

    // Count items per assigned cluster
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const meta = assignment.byEntryId.get(entry.id);
      expect(meta).toBeDefined();
      counts.set(meta!.id, (counts.get(meta!.id) ?? 0) + 1);
    }

    // Giant `global` blob is gone; all 6 semantic topic clusters exist and none exceeds 35 items
    expect(counts.has('global')).toBe(false);
    expect(counts.get('topic:cloud-ops')).toBe(15);
    expect(counts.get('topic:macos')).toBe(13);
    expect(counts.get('topic:ai-workflow')).toBe(12);
    expect(counts.get('topic:creative-media')).toBe(12);
    expect(counts.get('topic:engineering')).toBe(12);
    expect(counts.get('topic:memloom')).toBe(10);

    for (const [, count] of counts.entries()) {
      expect(count).toBeLessThanOrEqual(35);
    }

    // All 10 explicit project:* scopes remain cleanly preserved
    for (let pIdx = 0; pIdx < projectCounts.length; pIdx++) {
      const scope = `project:app-${pIdx + 1}`;
      expect(counts.get(scope)).toBe(projectCounts[pIdx]);
    }
  });

  it('assigns fallback topic clusters cleanly for anti-bloat memory types (rule, postmortem, working)', () => {
    const mk = (
      id: string,
      title: string,
      content: string,
      type: MemoryEntry['type']
    ): MemoryEntry => ({
      id,
      title,
      content,
      type,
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
      mk('r1', 'Always require dual approval', 'Never bypass manual sign-off checks.', 'rule'),
      mk('p1', 'May billing outage analysis', 'Ledger queue stalled after schema lock.', 'postmortem'),
      mk('w1', 'Current sprint scratchpad', 'Investigating retry jitter settings.', 'working'),
    ];
    // Pad global bucket so auto-clustering activates and exercises TYPE_FALLBACK_CLUSTERS
    for (let i = 0; i < 15; i++) {
      entries.push(
        mk(
          `pad-${i}`,
          `Standalone entry ${i}`,
          `Unclassified standalone body content ${i}.`,
          i % 3 === 0 ? 'rule' : i % 3 === 1 ? 'postmortem' : 'working'
        )
      );
    }

    const assignment = assignTopicClusters(entries);
    expect(assignment.autoClustered).toBe(true);
    expect(assignment.byEntryId.get('r1')?.id).toBe('topic:type-rule');
    expect(assignment.byEntryId.get('p1')?.id).toBe('topic:type-postmortem');
    expect(assignment.byEntryId.get('w1')?.id).toBe('topic:type-working');
  });

  it('guards NaN options, preserves focused rare tag hub beyond top-20 cap, and excludes expired TTL working entries by default', async () => {
    const { SqliteIndexStore, buildKnowledgeGraph } = await import('../src/index/index.js');
    const store = new SqliteIndexStore(':memory:');
    store.open();
    const fixedNow = new Date('2026-06-15T12:00:00.000Z');

    try {
      // Seed 25 recurring tags (each on 2 entries) + 1 rare focused tag on 1 entry + 1 expired working entry
      const rows = [];
      for (let i = 0; i < 25; i++) {
        const tag = `common-tag-${String(i).padStart(2, '0')}`;
        for (let k = 0; k < 2; k++) {
          rows.push({
            entry: {
              id: `mem-${i}-${k}`,
              title: `Common memory ${i}-${k}`,
              content: `Content for ${tag}`,
              type: 'note' as const,
              scope: 'global',
              tags: [tag, 'shared-hub'],
              status: 'active' as const,
              confidence: 1,
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
              accessCount: 0,
              filePath: `memories/mem-${i}-${k}.md`,
            },
            vector: [],
            provider: 'none',
          });
        }
      }
      rows.push({
        entry: {
          id: 'rare-target',
          title: 'Rare tag owner',
          content: 'Owned by rare focused tag.',
          type: 'rule' as const,
          scope: 'global',
          tags: ['rare-focus-tag', 'shared-hub'],
          status: 'active' as const,
          confidence: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:00.000Z',
          accessCount: 0,
          filePath: 'memories/rare-target.md',
        },
        vector: [],
        provider: 'none',
      });
      rows.push({
        entry: {
          id: 'expired-working-node',
          title: 'Expired working scratchpad',
          content: 'Should not appear in default active graph.',
          type: 'working' as const,
          scope: 'global',
          tags: ['temp'],
          expiresAt: '2026-06-10T00:00:00.000Z',
          status: 'active' as const,
          confidence: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:00.000Z',
          accessCount: 0,
          filePath: 'memories/expired-working-node.md',
        },
        vector: [],
        provider: 'none',
      });
      store.replaceAllRows(rows);

      // 1. NaN options fall back to safe defaults (no empty graph!) and expired working node is excluded
      const safeGraph = buildKnowledgeGraph(
        store,
        {
          maxNodes: Number.NaN,
          minSimilarity: Number.NaN,
          maxSemanticEdgesPerNode: Number.NaN,
          depth: Number.NaN,
        },
        fixedNow
      );
      expect(safeGraph.stats.memoryNodeCount).toBe(51);
      expect(safeGraph.nodes.some((n) => n.id === 'expired-working-node')).toBe(false);

      // 2. Focusing rare tag hub keeps tag:rare-focus-tag even when >20 other recurring tags exist
      const focused = buildKnowledgeGraph(
        store,
        { focusId: 'tag:rare-focus-tag', depth: 2, includeHubs: true },
        fixedNow
      );
      expect(focused.focus?.found).toBe(true);
      expect(focused.nodes.some((n) => n.id === 'tag:rare-focus-tag' && n.isFocus)).toBe(
        true
      );
      expect(focused.nodes.some((n) => n.id === 'rare-target')).toBe(true);
    } finally {
      store.close();
    }
  });
});
