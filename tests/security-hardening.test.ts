import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveVaultConfig, loadVaultConfig } from '../src/config.js';
import { createMemLoomRequestHandler } from '../src/server/http-server.js';
import { renderWebUI } from '../src/server/ui.js';
import { MemLoomEngine } from '../src/service.js';

interface MockResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
  json: () => Record<string, unknown>;
}

async function invokeHandler(
  handler: http.RequestListener,
  opts: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    body?: string | Record<string, unknown>;
  }
): Promise<MockResponse> {
  const reqEmitter = new EventEmitter() as http.IncomingMessage;
  reqEmitter.method = opts.method ?? 'GET';
  reqEmitter.url = opts.url;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  const rawBody =
    opts.body === undefined
      ? undefined
      : typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body);
  if (rawBody !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  if (rawBody !== undefined && !headers['content-length']) {
    headers['content-length'] = String(Buffer.byteLength(rawBody, 'utf8'));
  }
  reqEmitter.headers = headers;

  let statusCode = 200;
  let resHeaders: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];

  const done = new Promise<MockResponse>((resolve) => {
    const res = {
      writeHead(code: number, hdrs?: Record<string, string | string[]>) {
        statusCode = code;
        resHeaders = { ...(hdrs ?? {}) };
        return res;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
        }
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: statusCode,
          headers: resHeaders,
          body,
          json: () => JSON.parse(body || '{}') as Record<string, unknown>,
        });
      },
    } as unknown as http.ServerResponse;

    void handler(reqEmitter, res);
    queueMicrotask(() => {
      if (rawBody !== undefined) {
        reqEmitter.emit('data', Buffer.from(rawBody, 'utf8'));
      }
      reqEmitter.emit('end');
    });
  });

  return done;
}

describe('MemLoom Wave 1 Security Hardening, Secret Redaction & Config Hot-Reload', () => {
  let tmpDir: string;
  let vaultDir: string;
  let engine: MemLoomEngine;

  // Synthetic test-only secret strings (clearly fake fixtures)
  const FAKE_AWS_AK = 'AKIAIOSFODNN7EXAMPLE';
  const FAKE_GH_PAT = 'ghp_1234567890abcdef1234567890abcdef1234';
  const FAKE_JWT =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3RVc2VyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const FAKE_OPENAI_KEY = 'sk-' + 'proj-abcdefghijklmnopqrstuvwxyz1234567890ABCD';
  const FAKE_FEISHU_HOOK =
    'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-1234-1234-1234-1234567890ab';
  const FAKE_ZH_PASS = 'ProdRootPass#2026xyz';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-sec-test-'));
    vaultDir = path.join(tmpDir, 'vault');
    engine = new MemLoomEngine({ vaultPath: vaultDir });
    await engine.init();
  });

  afterEach(async () => {
    engine.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('Universal secret redaction across all direct write paths', () => {
    it('redacts secrets in save, update, merge, supersede, saveMemoryMd, and saveWikiPage on disk and SQLite', async () => {
      // 1. engine.save()
      const saved = await engine.save({
        title: `Deploy key ${FAKE_AWS_AK} runbook`,
        summary: `Uses OpenAI ${FAKE_OPENAI_KEY}`,
        content: `GitHub PAT: ${FAKE_GH_PAT}\nJWT: ${FAKE_JWT}\n线上数据库密码：${FAKE_ZH_PASS}\n正常中文说明保持不变。`,
        type: 'lesson',
        scope: 'project:ops',
      });

      const savedMd = await fs.readFile(
        path.join(vaultDir, saved.entry.filePath),
        'utf8'
      );
      const savedIndexed = engine.index.getEntry(saved.entry.id);
      for (const secret of [
        FAKE_AWS_AK,
        FAKE_OPENAI_KEY,
        FAKE_GH_PAT,
        FAKE_JWT,
        FAKE_ZH_PASS,
      ]) {
        expect(saved.entry.title).not.toContain(secret);
        expect(saved.entry.content).not.toContain(secret);
        expect(saved.entry.summary ?? '').not.toContain(secret);
        expect(savedMd).not.toContain(secret);
        expect(savedIndexed?.content ?? '').not.toContain(secret);
        expect(savedIndexed?.title ?? '').not.toContain(secret);
      }
      expect(saved.entry.content).toContain('正常中文说明保持不变。');

      // 2. engine.update()
      const updated = await engine.update(saved.entry.id, {
        title: `Alert bot ${FAKE_FEISHU_HOOK}`,
        summary: `Updated JWT ${FAKE_JWT}`,
        content: `Webhook endpoint: ${FAKE_FEISHU_HOOK}\n保留业务上下文。`,
      });
      const updatedMd = await fs.readFile(
        path.join(vaultDir, updated.filePath),
        'utf8'
      );
      const updatedIndexed = engine.index.getEntry(updated.id);
      expect(updated.title).not.toContain(FAKE_FEISHU_HOOK);
      expect(updated.summary).not.toContain(FAKE_JWT);
      expect(updated.content).not.toContain(FAKE_FEISHU_HOOK);
      expect(updatedMd).not.toContain(FAKE_FEISHU_HOOK);
      expect(updatedIndexed?.content ?? '').not.toContain(FAKE_FEISHU_HOOK);
      expect(updated.content).toContain('保留业务上下文。');

      // 3. engine.merge()
      const merged = await engine.merge({
        targetId: saved.entry.id,
        title: `Merged key ${FAKE_GH_PAT}`,
        summary: `Summary ${FAKE_AWS_AK}`,
        content: `Follow-up note with 密码：${FAKE_ZH_PASS} and key ${FAKE_OPENAI_KEY}`,
      });
      const mergedMd = await fs.readFile(
        path.join(vaultDir, merged.filePath),
        'utf8'
      );
      for (const secret of [FAKE_GH_PAT, FAKE_AWS_AK, FAKE_ZH_PASS, FAKE_OPENAI_KEY]) {
        expect(merged.title).not.toContain(secret);
        expect(merged.summary ?? '').not.toContain(secret);
        expect(merged.content).not.toContain(secret);
        expect(mergedMd).not.toContain(secret);
      }

      // 4. engine.supersede()
      const sup = await engine.supersede({
        oldId: saved.entry.id,
        reason: `Rotated leaked ${FAKE_AWS_AK} and ${FAKE_FEISHU_HOOK}`,
        replacement: {
          title: `New secret policy ${FAKE_OPENAI_KEY}`,
          summary: `No raw ${FAKE_GH_PAT}`,
          content: `Never commit ${FAKE_JWT} or 密码：${FAKE_ZH_PASS}. Use vaultctl.`,
        },
      });
      const supMd = await fs.readFile(
        path.join(vaultDir, sup.newEntry.filePath),
        'utf8'
      );
      const supIndexed = engine.index.getEntry(sup.newEntry.id);
      for (const secret of [
        FAKE_AWS_AK,
        FAKE_FEISHU_HOOK,
        FAKE_OPENAI_KEY,
        FAKE_GH_PAT,
        FAKE_JWT,
        FAKE_ZH_PASS,
      ]) {
        expect(sup.newEntry.title).not.toContain(secret);
        expect(sup.newEntry.summary ?? '').not.toContain(secret);
        expect(sup.newEntry.content).not.toContain(secret);
        expect(supMd).not.toContain(secret);
        expect(supIndexed?.content ?? '').not.toContain(secret);
      }
      expect(sup.newEntry.content).toContain('Use vaultctl.');

      // 5. engine.saveMemoryMd()
      const savedMemoryMd = await engine.saveMemoryMd(
        `# MemLoom Index\n- Do not leak ${FAKE_OPENAI_KEY} or ${FAKE_FEISHU_HOOK}\n- Clean entry stays.\n`
      );
      const diskMemoryMd = await fs.readFile(
        path.join(vaultDir, 'MEMORY.md'),
        'utf8'
      );
      expect(savedMemoryMd.content).not.toContain(FAKE_OPENAI_KEY);
      expect(savedMemoryMd.content).not.toContain(FAKE_FEISHU_HOOK);
      expect(diskMemoryMd).not.toContain(FAKE_OPENAI_KEY);
      expect(diskMemoryMd).not.toContain(FAKE_FEISHU_HOOK);
      expect(diskMemoryMd).toContain('Clean entry stays.');

      // 6. engine.saveWikiPage()
      const savedWiki = await engine.saveWikiPage(
        'ops-runbook',
        `# Ops Runbook\nAWS=${FAKE_AWS_AK}\n密码：${FAKE_ZH_PASS}\nSafe guidance preserved.\n`
      );
      const diskWiki = await fs.readFile(savedWiki.filePath, 'utf8');
      expect(savedWiki.content).not.toContain(FAKE_AWS_AK);
      expect(savedWiki.content).not.toContain(FAKE_ZH_PASS);
      expect(diskWiki).not.toContain(FAKE_AWS_AK);
      expect(diskWiki).not.toContain(FAKE_ZH_PASS);
      expect(diskWiki).toContain('Safe guidance preserved.');

      // 7. Secret redaction in keywords, aliases, anchors, and supersede replacement metadata
      const metaRedacted = await engine.save({
        title: 'Metadata secret redaction check',
        content: 'Clean body.',
        keywords: [`kw-${FAKE_AWS_AK}`, 'postgres'],
        aliases: [`alias-${FAKE_GH_PAT}`],
        anchors: [`AUTH_TOKEN=${FAKE_OPENAI_KEY}`, 'PG_POOL_MAX=20'],
        reviewReason: `Leaked ${FAKE_JWT} in review note`,
      });
      expect(metaRedacted.entry.keywords?.join(' ')).not.toContain(FAKE_AWS_AK);
      expect(metaRedacted.entry.keywords?.join(' ')).not.toContain(FAKE_GH_PAT);
      expect(metaRedacted.entry.anchors?.join(' ')).not.toContain(FAKE_OPENAI_KEY);
      expect(metaRedacted.entry.anchors).toContain('PG_POOL_MAX=20');
      expect(metaRedacted.entry.reviewReason ?? '').not.toContain(FAKE_JWT);

      const supMeta = await engine.supersede({
        oldId: metaRedacted.entry.id,
        replacement: {
          title: 'Clean replacement',
          content: 'Clean replacement body.',
          keywords: [`new-${FAKE_AWS_AK}`],
          anchors: [`TOKEN=${FAKE_GH_PAT}`, 'keep-verbatim=1'],
        },
      });
      expect(supMeta.newEntry.keywords?.join(' ')).not.toContain(FAKE_AWS_AK);
      expect(supMeta.newEntry.anchors?.join(' ')).not.toContain(FAKE_GH_PAT);
      expect(supMeta.newEntry.anchors).toContain('keep-verbatim=1');
    });

    it('returns HTTP 400 (never 500) on empty title/content PATCH, invalid ttlDays, self-supersede, and path-traversal observe sessionId', async () => {
      const handler = createMemLoomRequestHandler(engine, { authToken: '' });
      const created = await engine.save({
        title: 'Validation Target',
        content: 'Valid content.',
      });
      const id = created.entry.id;

      const emptyTitlePatch = await invokeHandler(handler, {
        method: 'PATCH',
        url: `/api/memories/${encodeURIComponent(id)}`,
        body: { title: '   ' },
      });
      expect(emptyTitlePatch.status).toBe(400);

      const badTtlCreate = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/memories',
        body: { title: 'Bad TTL', content: 'Body', ttlDays: -5 },
      });
      expect(badTtlCreate.status).toBe(400);

      const selfSupersede = await invokeHandler(handler, {
        method: 'POST',
        url: `/api/memories/${encodeURIComponent(id)}/supersede`,
        body: { newId: id },
      });
      expect(selfSupersede.status).toBe(400);

      const badObserveSession = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/observe',
        body: { sessionId: '../../etc/passwd', messages: [] },
      });
      expect(badObserveSession.status).toBe(400);
    });

    it('clears stale validTo and past expiresAt when undoDreamChange restores an archived expired memory', async () => {
      const expired = await engine.save({
        title: 'Expired Working Context Restorable',
        content: 'Unique token RESTORE_UNDO_CHECK_42 for bi-temporal recall.',
        type: 'working',
        scope: 'global',
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      const id = expired.entry.id;

      // Dream auto-archives expired working memory and stamps validTo
      const report = await engine.dream({ force: true, ruleOnly: true });
      expect(report.runId).toBeTruthy();
      expect(report.expiredArchived).toBeGreaterThanOrEqual(1);

      const detailRes = await engine.getDreamRunDetail(report.runId!);
      const archivedChange = detailRes?.detail.changes.find(
        (c) => c.kind === 'archived' && c.targetId === id
      );
      expect(archivedChange).toBeDefined();

      // Undo restores it to active AND clears past expiresAt + validTo so search & asOf recall it
      const undone = await engine.undoDreamChange({
        runId: report.runId!,
        changeId: archivedChange!.id,
        action: 'restore',
      });
      expect(undone.restored).toBe(true);

      const restored = await engine.get(id);
      expect(restored?.status).toBe('active');
      expect(restored?.expiresAt).toBeUndefined();
      expect(restored?.validTo).toBeUndefined();

      const hits = await engine.search({
        query: 'RESTORE_UNDO_CHECK_42',
        asOf: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(hits.some((h) => h.entry.id === id)).toBe(true);
    });
  });

  describe('HTTP server exact-port Origin/Referer & optional authToken hardening', () => {
    it('blocks cross-port localhost Origin/Referer with 403 and allows exact same-port local Origin', async () => {
      const handler = createMemLoomRequestHandler(engine, { authToken: '' });

      // Cross-port Origin -> 403
      const crossPortOrigin = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/memories',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://localhost:9999',
        },
        body: { title: 'Evil Cross Port', content: 'Should fail' },
      });
      expect(crossPortOrigin.status).toBe(403);
      expect(crossPortOrigin.json().error).toMatch(/cross-origin/i);

      // Implicit port 80 Origin against :4317 -> 403
      const defaultPortOrigin = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/memories',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://127.0.0.1',
        },
        body: { title: 'Port 80 mismatch', content: 'Should fail' },
      });
      expect(defaultPortOrigin.status).toBe(403);

      // Cross-port Referer -> 403
      const crossPortReferer = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/memories',
        headers: {
          host: '127.0.0.1:4317',
          referer: 'http://127.0.0.1:8080/attack.html',
        },
        body: { title: 'Evil Referer', content: 'Should fail' },
      });
      expect(crossPortReferer.status).toBe(403);
      expect(crossPortReferer.json().error).toMatch(/referer/i);

      // Same-port localhost Origin (127.0.0.1:4317 <-> localhost:4317) -> 201
      const samePortLocalhost = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/memories',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://localhost:4317',
        },
        body: { title: 'Same Port Localhost OK', content: 'Allowed on exact port.' },
      });
      expect(samePortLocalhost.status).toBe(201);

      // Same-port [::1]:4317 Origin -> 201
      const samePortIpv6 = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/memories',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://[::1]:4317',
          referer: 'http://127.0.0.1:4317/',
        },
        body: { title: 'Same Port IPv6 OK', content: 'Allowed on exact port.' },
      });
      expect(samePortIpv6.status).toBe(201);
    });

    it('enforces Bearer / X-MemLoom-Token when authToken is configured and injects it into Web UI', async () => {
      const token = 'memloom-local-secret-token-2026';
      const handler = createMemLoomRequestHandler(engine, { authToken: token });

      // Missing token on /api/stats -> 401
      const missingRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/stats',
        headers: { host: '127.0.0.1:4317' },
      });
      expect(missingRes.status).toBe(401);

      // Wrong token -> 401
      const wrongRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/stats',
        headers: {
          host: '127.0.0.1:4317',
          authorization: 'Bearer wrong-token',
        },
      });
      expect(wrongRes.status).toBe(401);

      // Valid Authorization: Bearer -> 200
      const bearerRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/stats',
        headers: {
          host: '127.0.0.1:4317',
          authorization: `Bearer ${token}`,
        },
      });
      expect(bearerRes.status).toBe(200);
      expect(bearerRes.json().vaultDir).toBe(vaultDir);

      // Valid X-MemLoom-Token -> 200
      const customHeaderRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/health',
        headers: {
          host: '127.0.0.1:4317',
          'x-memloom-token': token,
        },
      });
      expect(customHeaderRes.status).toBe(200);
      expect(customHeaderRes.json().ok).toBe(true);

      // Web UI HTML serves 200 and embeds AUTH_TOKEN safely for built-in browser requests
      const uiRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/',
        headers: { host: '127.0.0.1:4317' },
      });
      expect(uiRes.status).toBe(200);
      expect(uiRes.body).toContain(`const AUTH_TOKEN = ${JSON.stringify(token)};`);
      expect(uiRes.body).toContain("headers['X-MemLoom-Token'] = AUTH_TOKEN");

      // Token containing '<' is escaped safely in renderWebUI
      const escapedHtml = renderWebUI('tok</script><img src=x>');
      expect(escapedHtml).not.toContain('tok</script>');
      expect(escapedHtml).toContain('\\u003c/script>');
    });
  });

  describe('Cross-process config.json hot-reload', () => {
    it('detects external config.json modifications via refreshConfigIfChanged and sync getters', async () => {
      expect(engine.getUiLanguage()).toBe('zh');
      expect(engine.getTriageLlmConfig().provider).toBe('auto');

      // Simulate another CLI/MCP process updating .memloom/config.json on disk
      const externalCfg = await loadVaultConfig(vaultDir);
      externalCfg.uiLanguage = 'en';
      externalCfg.triageLlm = {
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        apiKeyEnv: 'GEMINI_API_KEY',
      };
      externalCfg.embedding = {
        preset: 'ollama-bge-m3',
        provider: 'ollama',
        model: 'bge-m3',
        dimensions: 1024,
        baseUrl: 'http://127.0.0.1:11434',
      };
      await saveVaultConfig(vaultDir, externalCfg);
      // Ensure mtime advances distinctly even on coarse filesystem clocks
      const future = new Date(Date.now() + 2000);
      await fs.utimes(engine.vault.paths.configFile, future, future);

      // Sync getter immediately picks up external change
      expect(engine.getUiLanguage()).toBe('en');
      expect(engine.getTriageLlmConfig()).toEqual({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        apiKeyEnv: 'GEMINI_API_KEY',
      });

      // Async stats & getEmbeddingStatus reflect reloaded config
      const stats = await engine.stats();
      expect(stats.uiLanguage).toBe('en');
      expect(stats.embedding.preset).toBe('ollama-bge-m3');

      // Second check with no further disk edits returns false
      expect(await engine.refreshConfigIfChanged()).toBe(false);

      // Another external edit picked up explicitly by async refreshConfigIfChanged()
      externalCfg.uiLanguage = 'zh';
      await saveVaultConfig(vaultDir, externalCfg);
      const future2 = new Date(Date.now() + 4000);
      await fs.utimes(engine.vault.paths.configFile, future2, future2);

      expect(await engine.refreshConfigIfChanged()).toBe(true);
      expect(engine.getUiLanguage()).toBe('zh');
    });
  });
});
