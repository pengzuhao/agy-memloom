import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_VIEW,
  buildAuditReportMarkdown,
  buildSaveWikiDocArgs,
  cleanTakeawayFallback,
  countInboxBuckets,
  countInboxRecommendations,
  filterAndSortInboxByRecTab,
  filterDreamHistoryRuns,
  filterInboxByBucket,
  formatAutoDreamProgressLabel,
  formatCompactTokens,
  formatDreamCadenceLabel,
  formatDurationCompact,
  formatKbCompact,
  formatReviewReason,
  getDefaultInboxRecTab,
  getInboxQuickActionTargets,
  getObservationalSampleConversation,
  getVisibleInboxBuckets,
  hasHighConfidenceSimilar,
  renderDreamHistoryCardHtml,
  renderDreamLockBannerHtml,
  renderDreamReportCardHtml,
  renderFeatureSwitchesCardHtml,
  renderHealthAndCircuitStripHtml,
  renderInboxEmptyStateHtml,
  renderOrganizeChangesHtml,
  resolveInboxBucket,
  resolveInboxBulkActionTargets,
  resolveInboxRecommendation,
  resolveInboxScore,
  toggleInboxSelectAllInTab,
} from '../src/mcp-app/client.js';
import {
  extractEvolutionChains,
  renderMindmapView,
  renderTimelineView,
  renderTopicBoardView,
} from '../src/mcp-app/graph-views.js';
import {
  DEFAULT_UI_LANGUAGE,
  I18N_EN,
  I18N_ZH,
  getReasonTagLabel,
  getStatusLabel,
  getTrustLabel,
  getTypeLabel,
  normalizeUiLanguage,
  t,
  type I18nKey,
} from '../src/mcp-app/i18n.js';
import {
  buildAdjacencyMap,
  computeFitCamera,
  computeNodeRadius,
  computeWheelZoomFactor,
  createSampleGraphData,
  cullOverlappingLabels,
  findNodeAtPoint,
  getNeighborhood,
  layoutGraph,
  screenToWorld,
  truncateLabel,
  worldToScreen,
  zoomCameraAt,
  type GraphCanvasEdge,
  type GraphCanvasNode,
} from '../src/mcp-app/graph.js';
import {
  classifyLinkTarget,
  escapeAttr,
  escapeHtml,
  formatRelativeTime,
  highlightTerms,
  renderMarkdown,
  toFileUri,
} from '../src/mcp-app/markdown.js';
import {
  SUPPORTED_APP_IMPORT_EXTENSIONS,
  buildAttachContextPayload,
  classifyImportFile,
  deriveHostFeatures,
  filterPaletteActions,
  isEditableTarget,
  isIgnoredImportPath,
  isMemoryExpired,
  moveFocusIndex,
  parseAnchorInput,
  parseKeywordInput,
  parseTagInput,
  unwrapToolResult,
  validateEnvVarName,
  type CommandPaletteAction,
  type MemoryEntryWithPath,
  type VaultScoreboard,
} from '../src/mcp-app/types.js';
import {
  buildScoreboardActionBusyKey,
  renderScoreboardAuditConsoleHtml,
} from '../src/mcp-app/views/scoreboard.js';
import { renderWebUI } from '../src/server/ui.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('MCP App Markdown Renderer & XSS Escaping', () => {
  it('escapes raw HTML tags, event handlers, and script payloads completely', () => {
    const malicious = [
      '# Title <script>alert("xss")</script>',
      '',
      '<img src=x onerror="alert(1)" />',
      '',
      '<svg/onload=alert(2)>',
      '',
      'Inline `<script>evil()</script>` code.',
    ].join('\n');

    const html = renderMarkdown(malicious);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<svg');
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot; /&gt;');
    expect(html).toContain('<code class="md-inline-code">&lt;script&gt;evil()&lt;/script&gt;</code>');
  });

  it('blocks javascript:, data:, vbscript:, file:, and path traversal links', () => {
    expect(classifyLinkTarget('javascript:alert(1)').kind).toBe('blocked');
    expect(classifyLinkTarget('JAVASCRIPT:void(0)').kind).toBe('blocked');
    expect(classifyLinkTarget('data:text/html,<script>alert(1)</script>').kind).toBe('blocked');
    expect(classifyLinkTarget('vbscript:msgbox(1)').kind).toBe('blocked');
    expect(classifyLinkTarget('file:///etc/passwd').kind).toBe('blocked');
    expect(classifyLinkTarget('//evil.example/steal').kind).toBe('blocked');
    expect(classifyLinkTarget('../memories/secret.md').kind).toBe('internal-memory');
    expect(classifyLinkTarget('../../memories/secret.md').kind).toBe('blocked');
    expect(classifyLinkTarget('memories/../secret.md').kind).toBe('blocked');
    expect(classifyLinkTarget('../etc/passwd').kind).toBe('blocked');

    const rendered = renderMarkdown(
      '[Click](javascript:alert(1)) and [Data](data:text/html,hi) and [Good](https://example.com/docs)'
    );
    expect(rendered).not.toContain('javascript:');
    expect(rendered).not.toContain('data:text/html');
    expect(rendered).toContain('class="md-blocked-link"');
    expect(rendered).toContain('data-external-link="https://example.com/docs"');
  });

  it('classifies and renders internal memories/, sources/, wiki/, and Unicode CJK links cleanly', () => {
    expect(classifyLinkTarget('memories/decision-node22.md')).toEqual({
      kind: 'internal-memory',
      href: 'memories/decision-node22.md',
      target: 'memories/decision-node22.md',
    });
    expect(classifyLinkTarget('memories/decision-采用-pg-1234.md')).toEqual({
      kind: 'internal-memory',
      href: 'memories/decision-采用-pg-1234.md',
      target: 'memories/decision-采用-pg-1234.md',
    });
    expect(classifyLinkTarget('../memories/lesson-线上-oom-5678.md')).toEqual({
      kind: 'internal-memory',
      href: 'memories/lesson-线上-oom-5678.md',
      target: 'memories/lesson-线上-oom-5678.md',
    });
    expect(classifyLinkTarget('../sources/web-guide-9999.md')).toEqual({
      kind: 'internal-memory',
      href: 'sources/web-guide-9999.md',
      target: 'sources/web-guide-9999.md',
    });
    expect(classifyLinkTarget('./wiki/project-memloom.md')).toEqual({
      kind: 'internal-wiki',
      href: 'wiki/project-memloom.md',
      target: 'project-memloom',
    });
    expect(classifyLinkTarget('memory:dec_123')).toEqual({
      kind: 'internal-memory',
      href: 'memory:dec_123',
      target: 'dec_123',
    });

    const html = renderMarkdown(
      'See [PG 决策](memories/decision-采用-pg-1234.md), [线上 OOM](../memories/lesson-线上-oom-5678.md), and [MemLoom Wiki](wiki/project-memloom.md).'
    );
    expect(html).not.toContain('md-blocked-link');
    expect(html).toContain('data-internal-memory="memories/decision-采用-pg-1234.md"');
    expect(html).toContain('data-internal-memory="memories/lesson-线上-oom-5678.md"');
    expect(html).toContain('data-internal-wiki="project-memloom"');
  });

  it('renders fenced code blocks with copy button, tables, task lists, and quotes', () => {
    const md = [
      '## Summary',
      '',
      '> Important **note** with *emphasis*.',
      '',
      '- [x] Completed step',
      '- [ ] Pending step',
      '',
      '| Key | Value |',
      '| --- | --- |',
      '| DB | SQLite |',
      '',
      '```ts',
      'const x = a < b && c > d;',
      '```',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<h2 class="md-h md-h2">Summary</h2>');
    expect(html).toContain('<blockquote class="md-quote">');
    expect(html).toContain('<strong>note</strong>');
    expect(html).toContain('<em>emphasis</em>');
    expect(html).toContain('md-check is-checked');
    expect(html).toContain('<table class="md-table">');
    expect(html).toContain('<td>SQLite</td>');
    expect(html).toContain('class="md-copy-btn"');
    expect(html).toContain('data-copy-code="const x = a &lt; b &amp;&amp; c &gt; d;"');
    expect(html).toContain('<span class="md-code-lang">ts</span>');
  });

  it('highlights search terms safely without allowing HTML injection', () => {
    const out = highlightTerms('Fix <script> SQLite FTS5 ranking', ['sqlite', 'fts5']);
    expect(out).toContain('&lt;script&gt;');
    expect(out).toContain('<mark class="ml-mark">SQLite</mark>');
    expect(out).toContain('<mark class="ml-mark">FTS5</mark>');
  });

  it('formats relative times in both zh and en, plus valid file:// URIs with spaces and CJK', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(formatRelativeTime('2026-12-23T11:59:40Z', 'zh', now)).toBe('刚刚');
    expect(formatRelativeTime('2026-12-23T11:45:00Z', 'zh', now)).toBe('15 分钟前');
    expect(formatRelativeTime('2026-12-23T09:00:00Z', 'zh', now)).toBe('3 小时前');
    expect(formatRelativeTime('2026-12-20T12:00:00Z', 'zh', now)).toBe('3 天前');
    expect(formatRelativeTime('2026-11-01T12:00:00Z', 'zh', now)).toBe('2026-11-01');

    expect(formatRelativeTime('2026-12-23T11:59:40Z', 'en', now)).toBe('just now');
    expect(formatRelativeTime('2026-12-23T11:45:00Z', 'en', now)).toBe('15m ago');
    expect(formatRelativeTime('2026-12-23T09:00:00Z', 'en', now)).toBe('3h ago');
    expect(formatRelativeTime('2026-12-20T12:00:00Z', 'en', now)).toBe('3d ago');
    expect(formatRelativeTime('2026-11-01T12:00:00Z', 'en', now)).toBe('2026-11-01');

    expect(toFileUri('/Users/dev/.memloom/vault', 'memories/my note 中文.md')).toBe(
      'file:///Users/dev/.memloom/vault/memories/my%20note%20%E4%B8%AD%E6%96%87.md'
    );
    expect(toFileUri('/ignored', '/abs/path/test.md')).toBe('file:///abs/path/test.md');
    expect(escapeAttr('a"b`c')).toBe('a&quot;b&#96;c');
    expect(escapeHtml("a'b&c")).toBe('a&#39;b&amp;c');
  });
});

describe('Bilingual i18n (Chinese Default + English Toggle)', () => {
  it('defaults to zh and normalizes unknown values safely', () => {
    expect(DEFAULT_UI_LANGUAGE).toBe('zh');
    expect(normalizeUiLanguage(undefined)).toBe('zh');
    expect(normalizeUiLanguage('invalid')).toBe('zh');
    expect(normalizeUiLanguage('zh')).toBe('zh');
    expect(normalizeUiLanguage('en')).toBe('en');
  });

  it('maintains 100% key and interpolation-placeholder parity between zh and en', () => {
    const zhKeys = Object.keys(I18N_ZH).sort();
    const enKeys = Object.keys(I18N_EN).sort();
    expect(enKeys).toEqual(zhKeys);

    const extractPlaceholders = (str: string) =>
      Array.from(str.matchAll(/\{([a-zA-Z0-9_]+)\}/g))
        .map((m) => m[1])
        .sort();

    for (const key of zhKeys as I18nKey[]) {
      expect(I18N_ZH[key].trim().length, `empty zh value for ${key}`).toBeGreaterThan(0);
      expect(I18N_EN[key].trim().length, `empty en value for ${key}`).toBeGreaterThan(0);
      expect(
        extractPlaceholders(I18N_EN[key]),
        `placeholder mismatch for ${key}`
      ).toEqual(extractPlaceholders(I18N_ZH[key]));
    }
  });

  it('interpolates variables and localizes types, trust levels, and statuses', () => {
    expect(t('zh', 'nav.graph')).toBe('图谱');
    expect(t('en', 'nav.graph')).toBe('Graph');
    expect(t('zh', 'nav.memories')).toBe('记忆库');
    expect(t('zh', 'nav.inbox')).toBe('待审');
    expect(t('zh', 'nav.wiki')).toBe('整理与 Wiki');
    expect(t('zh', 'nav.settings')).toBe('导入与设置');
    expect(t('zh', 'nav.remember')).toBe('+ 新建');
    expect(t('zh', 'detail.attachChat')).toBe('加入对话');
    expect(t('zh', 'empty.card.scan.title')).toBe('扫描本机 Antigravity 对话');
    expect(t('en', 'nav.memories')).toBe('Memories');
    expect(t('en', 'detail.attachChat')).toBe('Attach to Chat');
    expect(t('zh', 'inbox.similarBanner', { title: 'PG 选型', pct: 88 })).toBe(
      '与已有生效记忆「PG 选型」相似（88%）'
    );
    expect(t('zh', 'settings.restartBtn')).toBe('重启服务');
    expect(t('en', 'settings.restartBtn')).toBe('Restart Server');
    expect(t('zh', 'palette.act.restart')).toBe('重启 MemLoom 服务');
    expect(t('en', 'palette.act.restart')).toBe('Restart MemLoom Server');
    expect(
      t('zh', 'settings.restartUiChanged', { prev: 100, pid: 200, ms: 180 })
    ).toContain('PID 100 → 200');
    expect(
      t('zh', 'settings.restartRolledBack', { pid: 100, error: 'boom' })
    ).toContain('自动回滚');
    expect(getTypeLabel('zh', 'decision')).toBe('决策');
    expect(getTypeLabel('en', 'decision')).toBe('Decision');
    expect(getTrustLabel('zh', 'verified')).toBe('已验证');
    expect(getTrustLabel('zh', 'auto')).toBe('自动沉淀');
    expect(getStatusLabel('zh', 'superseded')).toBe('已替代');

    // Clear, jargon-free organize labels & tooltips in both zh and en
    expect(t('zh', 'dream.btnRun')).toBe('刷新手册与索引');
    expect(t('en', 'dream.btnRun')).toBe('Refresh Wiki & Index');
    expect(t('zh', 'dream.btnRunTooltip')).toContain('0-Token');
    expect(t('zh', 'dream.btnHelium')).toBe('AI 整理记忆');
    expect(t('zh', 'dream.btnHeliumShort')).toBe('AI 整理');
    expect(t('en', 'dream.btnHelium')).toBe('AI Organize');
    expect(t('en', 'dream.btnHeliumShort')).toBe('AI Organize');
    expect(t('zh', 'dream.btnHeliumTooltip')).toContain('Gemini Helium');
    expect(t('zh', 'dream.autoToggleOn')).toBe('自动整理：开');
    expect(t('zh', 'dream.autoToggleOff')).toBe('自动整理：关');
    expect(t('en', 'dream.autoToggleOn')).toBe('Auto Organize: On');
    expect(t('en', 'dream.autoToggleOff')).toBe('Auto Organize: Off');
  });
});

describe('Host Capability Gating & Client State Helpers', () => {
  it('hides conversation-only buttons in global full-page view and shows them in aux_pane', () => {
    const globalFlags = deriveHostFeatures({
      serverTools: {},
      openLinks: {},
    });
    expect(globalFlags).toEqual({
      canCallTools: true,
      canAttachToChat: false,
      canAskAgent: false,
      canOpenLinks: true,
    });

    const auxPaneFlags = deriveHostFeatures({
      serverTools: {},
      updateModelContext: {},
      message: {},
      openLinks: {},
    });
    expect(auxPaneFlags).toEqual({
      canCallTools: true,
      canAttachToChat: true,
      canAskAgent: true,
      canOpenLinks: true,
    });

    const disconnectedFlags = deriveHostFeatures(undefined);
    expect(disconnectedFlags.canAttachToChat).toBe(false);
    expect(disconnectedFlags.canAskAgent).toBe(false);
    expect(disconnectedFlags.canCallTools).toBe(false);
  });

  it('builds Antigravity updateModelContext payload with human-readable UI pill label', () => {
    const sample: MemoryEntryWithPath = {
      id: 'dec-1',
      title: 'Prefer Node 22 native SQLite',
      content: 'Use node:sqlite without native addons.',
      summary: 'Zero-addon SQLite policy',
      type: 'decision',
      scope: 'project:memloom',
      tags: ['sqlite', 'node'],
      status: 'active',
      confidence: 1,
      trustLevel: 'verified',
      createdAt: '2026-12-23T00:00:00Z',
      updatedAt: '2026-12-23T00:00:00Z',
      accessCount: 3,
      filePath: 'memories/dec-1.md',
    };

    const payload = buildAttachContextPayload(sample);
    expect(payload.content).toHaveLength(1);
    expect(payload.content[0]?.type).toBe('text');
    expect(payload.content[0]?._meta['com.google.antigravity/ui']).toEqual({
      label: 'Prefer Node 22 native SQLite',
      description: 'decision · project:memloom — Zero-addon SQLite policy',
    });
    expect(payload.content[0]?.text).toContain('Use node:sqlite without native addons.');
  });

  it('unwraps structuredContent, falls back to JSON text, and throws on isError', () => {
    expect(
      unwrapToolResult<{ count: number }>({
        structuredContent: { count: 42 },
        content: [{ type: 'text', text: 'ignored' }],
      })
    ).toEqual({ count: 42 });

    expect(
      unwrapToolResult<{ ok: boolean }>({
        content: [{ type: 'text', text: '{"ok":true}' }],
      })
    ).toEqual({ ok: true });

    expect(() =>
      unwrapToolResult({
        isError: true,
        content: [{ type: 'text', text: 'SSRF blocked: private IP' }],
      })
    ).toThrow('SSRF blocked: private IP');
  });

  it('handles command palette filtering, inbox focus clamping, tag parsing, and env var guard', () => {
    const actions: CommandPaletteAction[] = [
      { id: 'a1', label: 'Scan Antigravity Conversations', keywords: 'ingest scan', category: 'Actions' },
      { id: 'm1', label: 'Postgres index tuning', hint: 'lesson · work', keywords: 'sql db', category: 'Memory', memoryId: 'm1' },
    ];
    expect(filterPaletteActions(actions, 'antigravity')).toHaveLength(1);
    expect(filterPaletteActions(actions, 'postgres work')).toHaveLength(1);
    expect(filterPaletteActions(actions, 'nonexistent')).toHaveLength(0);

    expect(moveFocusIndex(0, 1, 3)).toBe(1);
    expect(moveFocusIndex(2, 1, 3)).toBe(2);
    expect(moveFocusIndex(0, -1, 3)).toBe(0);
    expect(moveFocusIndex(0, 1, 0)).toBe(-1);

    expect(parseTagInput(' TS, Node, ts,  SQLite ')).toEqual(['ts', 'node', 'sqlite']);
    expect(isEditableTarget('INPUT')).toBe(true);
    expect(isEditableTarget('TEXTAREA')).toBe(true);
    expect(isEditableTarget('DIV', false)).toBe(false);
    expect(isEditableTarget('DIV', true)).toBe(true);

    expect(validateEnvVarName('OPENAI_API_KEY').ok).toBe(true);
    expect(validateEnvVarName('').ok).toBe(true);
    expect(validateEnvVarName('sk-proj-abc123secret').ok).toBe(false);
    expect(validateEnvVarName('Bearer mytoken').ok).toBe(false);
  });

  it('classifies v0.4 local/third-party note formats and ignores VCS/OS metadata paths', () => {
    expect(SUPPORTED_APP_IMPORT_EXTENSIONS).toContain('.docx');
    expect(SUPPORTED_APP_IMPORT_EXTENSIONS).toContain('.note');
    expect(SUPPORTED_APP_IMPORT_EXTENSIONS).toContain('.enex');
    expect(SUPPORTED_APP_IMPORT_EXTENSIONS).toContain('.html');
    expect(SUPPORTED_APP_IMPORT_EXTENSIONS).toContain('.txt');

    expect(classifyImportFile('report.pdf')).toBe('binary');
    expect(classifyImportFile('有道导出.docx')).toBe('binary');
    expect(classifyImportFile('notes.md')).toBe('text');
    expect(classifyImportFile('youdao.note')).toBe('text');
    expect(classifyImportFile('evernote.enex')).toBe('text');
    expect(classifyImportFile('page.HTML')).toBe('text');
    expect(classifyImportFile('readme.txt')).toBe('text');
    expect(classifyImportFile('photo.png')).toBe('unsupported');
    expect(classifyImportFile('archive.zip')).toBe('unsupported');

    expect(isIgnoredImportPath('.git/config')).toBe(true);
    expect(isIgnoredImportPath('notes/node_modules/pkg/README.md')).toBe(true);
    expect(isIgnoredImportPath('export/.DS_Store')).toBe(true);
    expect(isIgnoredImportPath('docs/~$draft.docx')).toBe(true);
    expect(isIgnoredImportPath('有道云笔记/工作/架构决策.note')).toBe(false);
  });
});

describe('Built Single-File MCP App Bundle (dist/mcp/app.html)', () => {
  it('exists, stays under 750 KB, and obeys strict Antigravity CSP constraints', async () => {
    const bundlePath = path.join(ROOT_DIR, 'dist', 'mcp', 'app.html');
    const html = await fs.readFile(bundlePath, 'utf8');
    const sizeBytes = Buffer.byteLength(html, 'utf8');

    expect(sizeBytes).toBeGreaterThan(10_000);
    expect(sizeBytes).toBeLessThan(750 * 1024);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('<style>');
    expect(html).toContain('<script>');

    // Zero external CDN scripts/stylesheets or forbidden browser storage APIs
    expect(html).not.toMatch(/<script\s[^>]*src=/i);
    expect(html).not.toMatch(/<link\s[^>]*href=["']https?:/i);
    expect(html).not.toContain('localStorage');
    expect(html).not.toContain('indexedDB');
    expect(html).not.toContain('document.cookie');

    // Never renders a plaintext password/secret input for API keys
    expect(html).not.toMatch(/type=["']password["']/i);

    // Uses official MCP Apps SDK protocol + Antigravity aux-pane extension + bilingual i18n
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain('正在连接 MemLoom…');
    expect(html).toContain('ui/initialize');
    expect(html).toContain('com.google.antigravity/toggle-aux-pane');
    expect(html).toContain('app_set_ui_language');
    expect(html).toContain('app_get_graph');
    expect(html).toContain('app_restart_server');
    expect(html).toContain('data-restart-server');
    expect(html).toContain('ml-graph-canvas');
    expect(html).toContain('data-graph-mode');
    expect(html).toContain('data-graph-display-popover');
    expect(html).toContain('data-mm-focus-topic');
    expect(html).toContain('data-tl-filter');
    expect(html).toContain('data-goto-memories-topic');
    expect(html).toContain('data-filter-topic');
    expect(html).toContain('data-toggle-import-paste');
    expect(html).toContain('ml-mem-layout');
    expect(html).toContain('ml-bento-card');
    expect(html).toContain('ml-tl-trend-svg');
    expect(html).toContain('ml-import-hero-drop');
    expect(html).toContain('--r3: var(--border-radius-lg, 14px)');
    expect(html).toContain('data-inbox-batch-sel');
    expect(html).toContain('data-wiki-mode');
    expect(html).toContain('app_save_wiki_doc');
    expect(html).toContain('data-wiki-start-edit');
    expect(html).toContain('data-wiki-save-doc');
    expect(html).toContain('data-wiki-select-memory');
    expect(html).toContain('data-open-settings');
    expect(html).toContain('data-toggle-memories-filter');
    expect(html).toContain('data-inbox-confirm-cancel');
    expect(html).toContain('data-inbox-rec-tab');
    expect(html).toContain('data-inbox-analyze');
    expect(html).toContain('app_analyze_inbox');
    expect(html).toContain('app_triage_llm_config');
    expect(html).toContain('ml-triage-llm-form');
    expect(html).toContain('app_observe_session');
    expect(html).toContain('app_list_observations');
    expect(html).toContain('data-dismiss-dream-report');
    expect(html).toContain('data-dream-helium');
    expect(html).toContain('data-toggle-auto-dream');
    expect(html).toContain('data-open-auto-settings');
    expect(html).toContain('data-force-unlock-dream');
    expect(html).toContain('ml-dream-lock-banner');
    // Plan A Organize & Audit Ledger markers
    expect(html).toContain('data-nav="organize"');
    expect(html).toContain('app_get_dream_run_detail');
    expect(html).toContain('app_undo_dream_change');
    expect(html).toContain('data-undo-dream-change');
    expect(html).toContain('data-org-select-run');
    expect(html).toContain('data-org-run-filter');
    expect(html).toContain('data-org-detail-filter');
    expect(html).toContain('data-org-copy-report');
    expect(html).toContain('data-org-back');
    expect(html).toContain('data-run-dream="dry"');
    expect(html).toContain('ml-org-split');
    expect(html).toContain('ml-org-compare-strip');
    expect(html).toContain('ml-org-clean-table');
    expect(html).toContain('/memloom-dream');
    expect(html).toContain('com.google.antigravity/message');
    expect(html).toContain('gemini-4-hydrogen');
    expect(html).toContain('GEMINI_API_KEY');
    expect(html).toContain('generativelanguage.googleapis.com/v1beta/openai');
    expect(html).toContain('ml-dream-fallback-notice');
    expect(html).toContain('ml-dream-helium-inline');
    expect(html).toContain('data-om-fill-sample');
    expect(html).toContain('ml-observe-form');
    expect(html).toContain('data-toggle-lang');
    expect(html).toContain('webkitdirectory');
    expect(html).toContain('local-files');
    expect(html).toContain('.docx');
    expect(html).toContain('.enex');
    expect(html).toContain('.note');
    // Zero legacy blue-dot teaching hint bars or old Memories organize bar in rendered client code
    const topbarSource = await fs.readFile(path.join(ROOT_DIR, 'src', 'mcp-app', 'views', 'topbar.ts'), 'utf8');
    const memoriesSource = await fs.readFile(path.join(ROOT_DIR, 'src', 'mcp-app', 'views', 'memories.ts'), 'utf8');
    expect(topbarSource).not.toContain('ml-hint-bar');
    expect(memoriesSource).not.toContain('ml-hint-bar');
    expect(memoriesSource).not.toContain('ml-mem-subbar');
    // Verify strict 5-Tab topbar order: memories -> graph -> wiki -> import -> organize
    const idxMem = topbarSource.indexOf('data-nav="memories"');
    const idxGraph = topbarSource.indexOf('data-nav="graph"');
    const idxWiki = topbarSource.indexOf('data-nav="wiki"');
    const idxImport = topbarSource.indexOf('data-nav="import"');
    const idxOrg = topbarSource.indexOf('data-nav="organize"');
    expect(idxMem).toBeGreaterThan(-1);
    expect(idxGraph).toBeGreaterThan(idxMem);
    expect(idxWiki).toBeGreaterThan(idxGraph);
    expect(idxImport).toBeGreaterThan(idxWiki);
    expect(idxOrg).toBeGreaterThan(idxImport);
    // Bundle contains localized Chinese UI strings (UTF-8 or escaped)
    expect(html).toMatch(/记忆库|\\u8bb0\\u5fc6\\u5e93/i);
  });
});

describe('Plan A Organize & Audit Ledger Helpers (src/mcp-app/client.ts)', () => {
  it('filters runs across all/ai/auto/triage, formats duration/KB, and verifies bilingual Plan A keys', () => {
    expect(t('zh', 'nav.organize')).toBe('整理');
    expect(t('en', 'nav.organize')).toBe('Organize');
    expect(t('zh', 'org.btnDryRun')).toBe('试运行预览');
    expect(t('zh', 'org.btnRefresh')).toBe('仅刷新手册 (0 tok)');
    expect(t('zh', 'org.btnAiOrganize')).toBe('AI 全面整理');
    expect(t('en', 'org.btnAiOrganize')).toBe('AI Full Organize');
    expect(t('zh', 'org.diff.restoreBtn')).toBe('↩ 恢复入库');
    expect(t('zh', 'org.diff.restoredBtn')).toBe('✓ 已恢复入库（点击撤销）');
    expect(t('zh', 'org.fallbackNotice')).toContain('旧版本记录');

    const baseRun = {
      ranAt: '2026-12-24T10:00:00Z',
      model: 'gemini-helium',
      scannedMemories: 100,
      mergedCount: 1,
      supersededCount: 0,
      archivedCount: 1,
      titlesCleanedCount: 2,
      memoryMdLines: 54,
      memoryMdBytes: 4577,
      wikiPagesCount: 12,
      estimatedInputTokens: 1000,
      estimatedOutputTokens: 500,
      estimatedTotalTokens: 1500,
      toolCalls: 4,
      summary: 'summary',
    };
    const runs = [
      { ...baseRun, id: 'r-ai-manual', mode: 'helium' as const, trigger: 'manual' as const },
      { ...baseRun, id: 'r-ai-auto', mode: 'llm' as const, trigger: 'auto' as const },
      { ...baseRun, id: 'r-rule', mode: 'rule' as const, trigger: 'manual' as const },
      { ...baseRun, id: 'r-triage', mode: 'triage' as const, trigger: 'auto' as const },
    ];

    expect(filterDreamHistoryRuns(runs, 'all').map((r) => r.id)).toEqual([
      'r-ai-manual',
      'r-ai-auto',
      'r-rule',
      'r-triage',
    ]);
    expect(filterDreamHistoryRuns(runs, 'ai').map((r) => r.id)).toEqual([
      'r-ai-manual',
      'r-ai-auto',
    ]);
    expect(filterDreamHistoryRuns(runs, 'auto').map((r) => r.id)).toEqual([
      'r-ai-auto',
      'r-triage',
    ]);
    expect(filterDreamHistoryRuns(runs, 'triage').map((r) => r.id)).toEqual(['r-triage']);

    expect(formatDurationCompact(0)).toBe('');
    expect(formatDurationCompact(220)).toBe('0.2s');
    expect(formatDurationCompact(48_000)).toBe('48s');
    expect(formatDurationCompact(75_000)).toBe('1m15s');
    expect(formatKbCompact(4577)).toBe('4.47');
    expect(formatKbCompact(2048)).toBe('2');
  });

  it('renders Plan A per-item diffs, 1-click restore buttons, clean-title table, Markdown report, and escapes XSS', () => {
    const detail = {
      runId: 'run-audit-1',
      ranAt: '2026-12-24T12:00:00Z',
      mode: 'helium' as const,
      model: 'Gemini Helium',
      trigger: 'manual' as const,
      summary: 'Consolidated 119 -> 108 memories and recompiled 12 wiki pages.',
      durationMs: 48_000,
      estimatedInputTokens: 42_000,
      estimatedOutputTokens: 20_000,
      estimatedTotalTokens: 62_000,
      toolCalls: 14,
      before: {
        active: 119,
        archived: 60,
        superseded: 1,
        inbox: 0,
        wikiPages: 12,
        memoryMdLines: 51,
        memoryMdBytes: 4567,
      },
      after: {
        active: 108,
        archived: 71,
        superseded: 2,
        inbox: 0,
        wikiPages: 12,
        memoryMdLines: 54,
        memoryMdBytes: 4577,
      },
      counts: { added: 1, merged: 1, superseded: 1, archived: 2, cleaned: 1, wiki: 1 },
      changes: [
        {
          id: 'c-add',
          kind: 'added' as const,
          scope: 'project:barscale',
          targetId: 'mem-new-1',
          reason: 'Extracted standalone decision',
          afterTitle: 'Use native MenuBarAgent',
          afterSummary: 'Replaces adaptive placeholder blocks',
        },
        {
          id: 'c-sup',
          kind: 'superseded' as const,
          scope: 'project:barscale',
          oldId: 'mem-old-1',
          newId: 'mem-new-1',
          reason: 'New v0.1.0 architecture verified',
          beforeTitle: 'Adaptive placeholder blocks',
          afterTitle: 'Use native MenuBarAgent',
        },
        {
          id: 'c-arc-1',
          kind: 'archived' as const,
          scope: 'global',
          targetId: 'mem-noise-1',
          reason: 'Chatter fragment <script>alert(1)</script>',
          beforeTitle: 'Any workaround? <img src=x onerror=alert(1)>',
          restored: false,
        },
        {
          id: 'c-arc-2',
          kind: 'archived' as const,
          scope: 'global',
          targetId: 'mem-noise-2',
          reason: 'Restored by user',
          beforeTitle: 'Keep me around',
          restored: true,
        },
        {
          id: 'c-cln-1',
          kind: 'cleaned' as const,
          scope: 'global',
          targetId: 'mem-clean-1',
          beforeTitle: '结论：盲发按键导致假成功...',
          afterTitle: 'AGY-Pet 微信发消息假成功根因：sendMessage 盲发按键',
        },
        {
          id: 'c-wiki-1',
          kind: 'wiki' as const,
          scope: 'MEMORY.md',
          targetId: 'MEMORY.md',
          reason: 'Recompiled L1 digest',
          beforeTitle: '51 lines',
          afterTitle: '54 lines',
        },
      ],
    };

    const allHtml = renderOrganizeChangesHtml(detail, 'all', 'zh', 'run-audit-1:c-arc-1');
    expect(allHtml).toContain('data-undo-dream-change="c-arc-1"');
    expect(allHtml).toContain('data-undo-run-id="run-audit-1"');
    expect(allHtml).toContain('处理中…');
    expect(allHtml).toContain('ml-btn-ok-outline');
    expect(allHtml).toContain('✓ 已恢复入库（点击撤销）');
    expect(allHtml).toContain('data-select-memory="mem-new-1" data-switch-memories="1"');
    expect(allHtml).toContain('ml-org-clean-table');
    expect(allHtml).toContain('AGY-Pet 微信发消息假成功根因');
    expect(allHtml).not.toContain('<script>');
    expect(allHtml).not.toContain('<img');
    expect(allHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const emptyMergedHtml = renderOrganizeChangesHtml(detail, 'merged', 'en', null);
    expect(emptyMergedHtml).toContain('ml-org-empty-cat');
    expect(emptyMergedHtml).toContain('No changes in this category.');

    const mdZh = buildAuditReportMarkdown(detail, 'zh');
    expect(mdZh).toContain('119 → 108');
    expect(mdZh).toContain('run-audit-1');
    expect(mdZh).toContain('Use native MenuBarAgent');
    expect(mdZh).toContain('*(已恢复)*');

    const mdEn = buildAuditReportMarkdown(detail, 'en');
    expect(mdEn).toContain('## Change Details');
    expect(mdEn).toContain('*(restored)*');
  });
});

describe('Knowledge Graph Modes 2–4 Renderers (Style B Craft — src/mcp-app/graph-views.ts)', () => {
  it('renders balanced L1-first Mindmap expanding ONLY 1 focused topic at a time (Top 6 + view-more)', () => {
    const sample = createSampleGraphData('zh');
    const html = renderMindmapView(sample, {
      lang: 'zh',
      selectedId: sample.nodes[0]?.id ?? null,
      searchQuery: '',
      isDark: true,
    });

    expect(html).toContain('ml-mm-stage');
    expect(html).toContain('ml-mm-root-card');
    expect(html).toContain('data-mm-focus-topic=');
    expect(html).toContain('data-graph-select=');
    expect(html).not.toMatch(/\sonclick=/i);
    // Default expands ONLY 1 topic branch at a time
    const expandedMatches = html.match(/aria-expanded="true"/g) ?? [];
    expect(expandedMatches).toHaveLength(1);

    // Large 12-item topic caps visible leaves to 6 and renders "+ 查看该主题其余 6 条 →"
    const bigTopicNodes = Array.from({ length: 12 }, (_, idx) => ({
      id: `ops-${idx + 1}`,
      kind: 'memory' as const,
      title: `Ops Decision ${idx + 1}`,
      type: 'decision' as const,
      scope: 'global',
      cluster: 'topic:ops',
      clusterLabel: '运维与云原生',
      updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T10:00:00Z`,
      degree: 12 - idx,
    }));
    const bigHtml = renderMindmapView(
      {
        nodes: [
          ...bigTopicNodes,
          {
            id: 'mac-1',
            kind: 'memory' as const,
            title: 'macOS Swift Tip',
            type: 'lesson' as const,
            scope: 'global',
            cluster: 'topic:macos',
            clusterLabel: 'macOS 工具开发',
            updatedAt: '2026-12-23T10:00:00Z',
            degree: 2,
          },
        ],
        edges: [],
      },
      { lang: 'zh', selectedId: null, focusedTopicId: 'topic:ops', isDark: true }
    );
    expect((bigHtml.match(/class="ml-mm-leaf-btn(?:\s|")/g) ?? []).length).toBe(6);
    expect(bigHtml).toContain('data-goto-memories-topic="topic:ops"');
    expect(bigHtml).toContain('+ 查看该主题其余 6 条 →');

    // Switching focus to topic:macos collapses topic:ops leaves and shows mac-1
    const switchedHtml = renderMindmapView(
      {
        nodes: [
          ...bigTopicNodes,
          {
            id: 'mac-1',
            kind: 'memory' as const,
            title: 'macOS Swift Tip',
            type: 'lesson' as const,
            scope: 'global',
            cluster: 'topic:macos',
            clusterLabel: 'macOS 工具开发',
            updatedAt: '2026-12-23T10:00:00Z',
            degree: 2,
          },
        ],
        edges: [],
      },
      { lang: 'zh', selectedId: null, focusedTopicId: 'topic:macos', isDark: true }
    );
    expect(switchedHtml).toContain('macOS Swift Tip');
    expect(switchedHtml).not.toContain('Ops Decision 1');
  });

  it('renders uniform-height Craft Bento Topic Grid (Top 3 curated memories + 查看全部 + 定位星际)', () => {
    const sample = createSampleGraphData('zh');
    const html = renderTopicBoardView(sample, {
      lang: 'zh',
      selectedId: sample.nodes[0]?.id ?? null,
      topicFilter: 'all',
      isDark: true,
    });

    expect(html).toContain('ml-bento-grid');
    expect(html).toContain('ml-bento-card');
    expect(html).toContain('data-locate-cluster=');
    expect(html).toContain('data-goto-memories-topic=');
    expect(html).toContain('data-graph-select=');
    expect(html).not.toMatch(/\sonclick=/i);

    // Verify Top-3 curation + remaining count on a 10-item topic
    const tenNodes = Array.from({ length: 10 }, (_, idx) => ({
      id: `b-${idx + 1}`,
      kind: 'memory' as const,
      title: `Memory #${idx + 1}`,
      type: 'fact' as const,
      scope: 'global',
      cluster: 'topic:eng',
      clusterLabel: '工程规范',
      takeaway: `Summary ${idx + 1}`,
      updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T10:00:00Z`,
      degree: 1,
    }));
    const bentoHtml = renderTopicBoardView(
      { nodes: tenNodes, edges: [] },
      { lang: 'zh', selectedId: null, topicFilter: 'topic:eng', isDark: false }
    );
    expect((bentoHtml.match(/class="ml-bento-item(?:\s|")/g) ?? []).length).toBe(3);
    expect(bentoHtml).toContain('还有 7 条记忆');
    expect(bentoHtml).toContain('查看全部 10 条 →');
    expect(bentoHtml).toContain('定位星际');
  });

  it('renders Visual Evolution Timeline with SVG trend chart, Diff Evolution Cards, Milestone filters, and XSS escaping', () => {
    const sample = createSampleGraphData('zh');
    const chains = extractEvolutionChains(sample);
    expect(chains.length).toBeGreaterThan(0);

    const html = renderTimelineView(sample, {
      lang: 'zh',
      selectedId: null,
      timelineFilter: 'key',
      timelineChainsOnly: false,
      isDark: true,
    });
    expect(html).toContain('ml-tl-dash-grid');
    expect(html).toContain('ml-tl-trend-svg');
    expect(html).toContain('ml-tl-kpi-card');
    expect(html).toContain('ml-tl-diff-card');
    expect(html).toContain('旧方案 · 已替代');
    expect(html).toContain('当前生效');
    expect(html).toContain('data-timeline-chains-only="1"');
    expect(html).toContain('data-tl-filter="key"');
    expect(html).toContain('data-tl-filter="decision"');
    expect(html).toContain('data-tl-filter="lesson"');
    expect(html).toContain('data-tl-filter="all"');
    expect(html).toContain('ml-tl-rail');
    expect(html).toContain('ml-tl-milestone');
    expect(html).not.toMatch(/\sonclick=/i);

    const chainsOnlyHtml = renderTimelineView(sample, {
      lang: 'zh',
      selectedId: null,
      timelineChainsOnly: true,
      isDark: true,
    });
    expect(chainsOnlyHtml).toContain('显示全部时间线');

    // Verify decision-only vs all milestone filtering
    const decisionOnlyHtml = renderTimelineView(sample, {
      lang: 'zh',
      selectedId: null,
      timelineFilter: 'decision',
      isDark: true,
    });
    const allMilestonesHtml = renderTimelineView(sample, {
      lang: 'zh',
      selectedId: null,
      timelineFilter: 'all',
      isDark: true,
    });
    expect((allMilestonesHtml.match(/class="ml-tl-milestone(?:\s|")/g) ?? []).length).toBeGreaterThan(
      (decisionOnlyHtml.match(/class="ml-tl-milestone(?:\s|")/g) ?? []).length
    );

    // Verify XSS payloads in titles are safely escaped
    const xssPayload = {
      nodes: [
        {
          id: 'xss1',
          kind: 'memory' as const,
          title: '<img src=x onerror=alert(1)>',
          type: 'lesson' as const,
          scope: 'global',
          cluster: 'sec',
          clusterLabel: 'Security',
          takeaway: '<script>evil()</script>',
          updatedAt: '2026-04-19T10:00:00Z',
          degree: 0,
        },
      ],
      edges: [],
    };
    const safeBoard = renderTopicBoardView(xssPayload, { lang: 'en', selectedId: null });
    expect(safeBoard).not.toContain('<script>');
    expect(safeBoard).not.toContain('<img');
    expect(safeBoard).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('renders ultra-clean empty Inbox state with ZERO subbar and ZERO dead disabled buttons, plus AutoDream progress & history helpers', () => {
    const emptyInboxHtml = renderInboxEmptyStateHtml('zh', false);
    expect(emptyInboxHtml).toContain('ml-inbox-empty-card');
    expect(emptyInboxHtml).toContain('待确认已清空');
    expect(emptyInboxHtml).toContain('扫描最新对话');
    expect(emptyInboxHtml).toContain('去新增导入');
    expect(emptyInboxHtml).toContain('data-import-sub="add"');
    expect(emptyInboxHtml).not.toContain('ml-subbar');
    expect(emptyInboxHtml).not.toContain('disabled');

    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(4200)).toBe('4.2k');
    expect(formatCompactTokens(12500)).toBe('13k');

    const now = Date.parse('2026-12-24T12:00:00Z');
    const progDefault = formatAutoDreamProgressLabel(
      {
        lastRuleDreamAt: '2026-12-24T06:00:00Z',
        sessionsSinceLastDream: 15,
        lastSemanticQueueCount: 2,
      },
      null,
      'zh',
      now
    );
    expect(progDefault).toBe('阶段1 6h/12h · 0.3d/3d · 阶段2 冷却 24h · 队列 2/5 · 本周 0/7');

    const progNeverEn = formatAutoDreamProgressLabel(
      { sessionsSinceLastDream: 0 },
      {
        enabled: true,
        minHoursSinceLast: 24,
        minMemoryChanges: 20,
        minQuestionsSinceLast: 100,
        model: 'gemini-helium-medium',
        rule: { minCooldownHours: 8, minDaysSinceLast: 2 },
        agent: { minCooldownHours: 48, minSemanticItems: 6, maxRunsPerWeek: 3 },
      },
      'en',
      now,
      {
        agentCircuitBroken: false,
        consecutiveAgentFailures: 0,
        maxConsecutiveFailures: 3,
        runsInLast7Days: 1,
        maxRunsPerWeek: 3,
        lastSemanticQueueCount: 4,
      }
    );
    expect(progNeverEn).toBe('S1 Never (8h/2d) · S2 Queue 4/6 · Week 1/3');

    const progRanCustom = formatAutoDreamProgressLabel(
      {
        lastRuleDreamAt: '2026-12-23T12:00:00Z',
        sessionsSinceLastDream: 10,
      },
      {
        enabled: true,
        minHoursSinceLast: 24,
        minMemoryChanges: 20,
        minQuestionsSinceLast: 100,
        model: 'gemini-helium-medium',
        rule: { minCooldownHours: 12, minDaysSinceLast: 3 },
        agent: { minCooldownHours: 24, minSemanticItems: 5, maxRunsPerWeek: 7 },
      },
      'en',
      now,
      {
        agentCircuitBroken: false,
        consecutiveAgentFailures: 0,
        maxConsecutiveFailures: 3,
        runsInLast7Days: 2,
        maxRunsPerWeek: 7,
        lastSemanticQueueCount: 5,
      }
    );
    expect(progRanCustom).toBe('S1 24h/12h · 1d/3d · S2 24h · Queue 5/5 · Week 2/7');

    const histHtml = renderDreamHistoryCardHtml(
      [
        {
          id: 'run-1',
          ranAt: '2026-12-24T10:00:00Z',
          mode: 'helium',
          model: 'gemini-helium-medium',
          trigger: 'auto',
          scannedMemories: 95,
          mergedCount: 2,
          supersededCount: 1,
          archivedCount: 0,
          titlesCleanedCount: 3,
          memoryMdLines: 72,
          memoryMdBytes: 4200,
          wikiPagesCount: 6,
          estimatedInputTokens: 3100,
          estimatedOutputTokens: 1100,
          estimatedTotalTokens: 4200,
          toolCalls: 8,
          summary: 'Merged 2 duplicates & updated MEMORY.md',
        },
      ],
      'zh',
      false,
      now
    );
    expect(histHtml).toContain('Helium');
    expect(histHtml).toContain('~4.2k tok');
    expect(histHtml).toContain('合并 2 · 替代 1 · 归档 0 · 清洗 3');
  });
});

describe('Inbox Smart Buckets & Focus Triage Helpers (src/mcp-app/client.ts)', () => {
  it('enforces >= 0.75 duplicate threshold, counts buckets, and prioritizes recommended in Focus Triage', () => {
    const items = [
      { id: 'c1', bucket: 'chatter' as const, similar: null },
      {
        id: 'r1',
        bucket: 'recommended' as const,
        similar: { id: 'm1', title: 'Unrelated', type: 'note' as const, scope: 'global', similarity: 0.33 },
      },
      {
        id: 'd1',
        bucket: 'duplicate' as const,
        similar: { id: 'm2', title: 'Exact Match', type: 'lesson' as const, scope: 'global', similarity: 0.92 },
      },
      { id: 'r2', bucket: 'recommended' as const, similar: null },
      {
        id: 'legacy-dup',
        similar: { id: 'm3', title: 'Threshold Hit', type: 'decision' as const, scope: 'global', similarity: 0.75 },
      },
      {
        id: 'legacy-low',
        similar: { id: 'm4', title: 'Below Threshold', type: 'decision' as const, scope: 'global', similarity: 0.74 },
      },
    ];

    expect(hasHighConfidenceSimilar(items[1]!)).toBe(false);
    expect(hasHighConfidenceSimilar(items[2]!)).toBe(true);
    expect(hasHighConfidenceSimilar(items[4]!)).toBe(true);
    expect(hasHighConfidenceSimilar(items[5]!)).toBe(false);

    expect(resolveInboxBucket(items[0]!)).toBe('chatter');
    expect(resolveInboxBucket(items[4]!)).toBe('duplicate');
    expect(resolveInboxBucket(items[5]!)).toBe('recommended');

    expect(countInboxBuckets(items)).toEqual({
      all: 6,
      recommended: 3,
      duplicate: 2,
      chatter: 1,
    });

    expect(filterInboxByBucket(items, 'chatter').map((i) => i.id)).toEqual(['c1']);
    expect(filterInboxByBucket(items, 'duplicate').map((i) => i.id)).toEqual(['d1', 'legacy-dup']);

    expect(
      cleanTakeawayFallback(undefined, '> **Review Hint**: check me\nUse [WAL mode](memories/wal.md) <truncated 200 bytes>')
    ).toBe('Use WAL mode');
  });

  it('defaults to memories view, hides empty (0) buckets, and builds quick-action & wiki-edit payloads', () => {
    expect(DEFAULT_APP_VIEW).toBe('memories');

    // Only 1 non-empty bucket (e.g. 31 recommended, 0 duplicate, 0 chatter) -> hide redundant bucket tabs
    expect(getVisibleInboxBuckets({ all: 31, recommended: 31, duplicate: 0, chatter: 0 })).toEqual([]);
    expect(getVisibleInboxBuckets({ all: 0, recommended: 0, duplicate: 0, chatter: 0 })).toEqual([]);
    // >=2 non-empty buckets -> show 'all' + only non-empty buckets (never empty 0 buckets)
    expect(getVisibleInboxBuckets({ all: 10, recommended: 8, duplicate: 2, chatter: 0 })).toEqual([
      'all',
      'recommended',
      'duplicate',
    ]);
    expect(getVisibleInboxBuckets({ all: 12, recommended: 8, duplicate: 2, chatter: 2 })).toEqual([
      'all',
      'recommended',
      'duplicate',
      'chatter',
    ]);

    const mixed = [
      { id: 'r1', bucket: 'recommended' as const, similar: null },
      { id: 'd1', bucket: 'duplicate' as const, similar: { id: 'm1', title: 'X', type: 'fact' as const, scope: 'global', similarity: 0.9 } },
      { id: 'c1', bucket: 'chatter' as const, similar: null },
    ];
    // In 'all' view: approve targets recommended items; cancel targets all visible items
    const allTargets = getInboxQuickActionTargets(mixed, 'all');
    expect(allTargets.approveTargets.map((i) => i.id)).toEqual(['r1']);
    expect(allTargets.cancelTargets.map((i) => i.id)).toEqual(['r1', 'd1', 'c1']);

    // In 'duplicate' view: both approve & cancel target duplicate bucket
    const dupTargets = getInboxQuickActionTargets(mixed, 'duplicate');
    expect(dupTargets.approveTargets.map((i) => i.id)).toEqual(['d1']);
    expect(dupTargets.cancelTargets.map((i) => i.id)).toEqual(['d1']);

    // Direct Wiki / MEMORY.md save payload builder
    expect(buildSaveWikiDocArgs('memory-md', '# Digest\n')).toEqual({
      target: 'memory-md',
      content: '# Digest\n',
    });
    expect(buildSaveWikiDocArgs('project-memloom', '# MemLoom\n')).toEqual({
      target: 'wiki',
      slug: 'project-memloom',
      content: '# MemLoom\n',
    });
  });

  it('sorts keep & discard recommendations descending by 0-100 score, enforces mutually exclusive targets, supports select-all, and localizes all 10 reason tags', () => {
    const items = [
      {
        id: 'k-mid',
        confidence: 0.7,
        similar: null,
        triage: {
          recommendation: 'keep' as const,
          score: 74,
          keepScore: 74,
          discardScore: 18,
          reasonTags: ['user-preference' as const],
          reason: 'Explicit coding preference',
          analyzedBy: 'heuristic' as const,
          evaluatedAt: '2026-12-23T00:00:00Z',
        },
      },
      {
        id: 'd-low',
        confidence: 0.5,
        similar: null,
        triage: {
          recommendation: 'discard' as const,
          score: 62,
          keepScore: 30,
          discardScore: 62,
          reasonTags: ['low-density' as const],
          reason: 'Short contextless fragment',
          analyzedBy: 'heuristic' as const,
          evaluatedAt: '2026-12-23T00:00:00Z',
        },
      },
      {
        id: 'k-high',
        confidence: 0.9,
        similar: null,
        triage: {
          recommendation: 'keep' as const,
          score: 95,
          keepScore: 95,
          discardScore: 5,
          reasonTags: ['architecture-decision' as const, 'high-novelty' as const],
          reason: 'Core storage architecture decision',
          analyzedBy: 'llm' as const,
          model: 'qwen2.5:7b',
          evaluatedAt: '2026-12-23T00:00:00Z',
        },
      },
      {
        id: 'd-high',
        confidence: 0.8,
        similar: { id: 'm1', title: 'Existing', type: 'fact' as const, scope: 'global', similarity: 0.88 },
        triage: {
          recommendation: 'discard' as const,
          score: 91,
          keepScore: 20,
          discardScore: 91,
          reasonTags: ['near-duplicate' as const],
          reason: '88% duplicate of existing memory',
          analyzedBy: 'heuristic' as const,
          evaluatedAt: '2026-12-23T00:00:00Z',
        },
      },
    ];

    expect(resolveInboxRecommendation(items[0]!)).toBe('keep');
    expect(resolveInboxRecommendation(items[1]!)).toBe('discard');
    expect(resolveInboxScore(items[2]!)).toBe(95);
    expect(countInboxRecommendations(items)).toEqual({ all: 4, keep: 2, discard: 2 });
    expect(getDefaultInboxRecTab(items)).toBe('keep');
    expect(getDefaultInboxRecTab([items[1]!, items[3]!])).toBe('discard');
    expect(getDefaultInboxRecTab([])).toBe('all');

    // Descending retention-value score order in keep, discard, and all tabs
    expect(filterAndSortInboxByRecTab(items, 'keep').map((i) => i.id)).toEqual(['k-high', 'k-mid']);
    expect(filterAndSortInboxByRecTab(items, 'discard').map((i) => i.id)).toEqual(['d-low', 'd-high']);
    expect(filterAndSortInboxByRecTab(items, 'all').map((i) => i.id)).toEqual(['k-high', 'k-mid', 'd-low', 'd-high']);

    // Mutually exclusive bulk targets when nothing is selected (NEVER mixes keep & discard!)
    const noSel = resolveInboxBulkActionTargets(items, 'all', new Set());
    expect(noSel.keepIsSelection).toBe(false);
    expect(noSel.discardIsSelection).toBe(false);
    expect(noSel.keepTargets.map((i) => i.id)).toEqual(['k-high', 'k-mid']);
    expect(noSel.discardTargets.map((i) => i.id)).toEqual(['d-low', 'd-high']);

    // When specific items are checked in the active tab, bulk action operates ONLY on checked items
    const withSel = resolveInboxBulkActionTargets(items, 'keep', new Set(['k-high']));
    expect(withSel.keepIsSelection).toBe(true);
    expect(withSel.keepTargets.map((i) => i.id)).toEqual(['k-high']);

    // Select-all toggles all visible IDs cleanly
    const sel = new Set<string>();
    expect(toggleInboxSelectAllInTab(['k-high', 'k-mid'], sel)).toBe(true);
    expect(Array.from(sel).sort()).toEqual(['k-high', 'k-mid']);
    expect(toggleInboxSelectAllInTab(['k-high', 'k-mid'], sel)).toBe(false);
    expect(sel.size).toBe(0);

    // Reason tags localized cleanly in both zh and en
    expect(getReasonTagLabel('zh', 'architecture-decision')).toBe('架构决策');
    expect(getReasonTagLabel('zh', 'incident-lesson')).toBe('排障教训');
    expect(getReasonTagLabel('zh', 'near-duplicate')).toBe('高度重复');
    expect(getReasonTagLabel('zh', 'small-talk')).toBe('寒暄水话');
    expect(getReasonTagLabel('zh', 'transient-chatter')).toBe('过程日志');
    expect(getReasonTagLabel('en', 'architecture-decision')).toBe('Architecture');
    expect(getReasonTagLabel('en', 'near-duplicate')).toBe('Duplicate');
  });

  it('renders AutoDream dry-run/applied report card with dates, duplicates, conflicts, dismiss button, and provides Observational Memory samples', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(formatDreamCadenceLabel(null, 'zh', now)).toBe('Dream: 未运行');
    expect(formatDreamCadenceLabel(null, 'en', now)).toBe('Dream: Never run');
    expect(
      formatDreamCadenceLabel(
        { lastDreamAt: '2026-12-23T10:00:00Z', sessionsSinceLastDream: 3, minSessionsSinceLast: 5 },
        'zh',
        now
      )
    ).toBe('Dream: 2 小时前 · 3/5 会话');

    const runReport = {
      ranAt: '2026-12-23T12:00:00Z',
      dryRun: false,
      skipped: false,
      scannedMemories: 24,
      normalizedDates: 1,
      duplicatePairsFound: 1,
      mergesApplied: 0,
      conflictsDetected: 1,
      memoryMdLines: 64,
      wikiPagesCompiled: ['wiki/ops.md'],
      summary: 'Dream run complete',
      durationMs: 42,
      actions: [
        {
          type: 'normalize_date' as const,
          applied: true,
          memoryIds: ['m-date'],
          description: 'Normalized "yesterday" -> 2026-12-22',
        },
        {
          type: 'merge_duplicate' as const,
          applied: false,
          memoryIds: ['m-dup-1', 'm-dup-2'],
          description: 'Merge duplicate Redis timeout notes',
        },
        {
          type: 'flag_conflict' as const,
          applied: false,
          memoryIds: ['m-conf-1', 'm-conf-2'],
          description: 'Conflict between <script>old</script> and new timeout policy',
        },
      ],
    };

    const html = renderDreamReportCardHtml(runReport, 'zh', false);
    expect(html).toContain('Dream 整理完成');
    expect(html).not.toContain('试运行');
    expect(html).toContain('本地规则引擎');
    expect(html).toContain('data-dismiss-dream-report="1"');
    expect(html).toContain('data-run-dream="merge"');
    expect(html).toContain('相对日期归一化明细（1）');
    expect(html).toContain('重复记忆建议（1）');
    expect(html).toContain('潜在冲突提醒（1）');
    expect(html).toContain('data-wiki-select-memory="m-conf-1"');
    expect(html).toContain('data-wiki-select-memory="m-conf-2"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;old&lt;/script&gt;');

    // v0.8 LLM-enhanced engine badge (zh & en)
    const llmReport = {
      ...runReport,
      dryRun: false,
      llmEnhanced: true,
      llmModel: 'gemini-4-hydrogen',
    };
    const llmHtmlZh = renderDreamReportCardHtml(llmReport, 'zh', false);
    expect(llmHtmlZh).toContain('ml-badge is-info');
    expect(llmHtmlZh).toContain('模型增强 · gemini-4-hydrogen');
    expect(llmHtmlZh).not.toContain('本地规则引擎');

    const llmHtmlEn = renderDreamReportCardHtml(llmReport, 'en', false);
    expect(llmHtmlEn).toContain('LLM Enhanced · gemini-4-hydrogen');

    // v0.8 LLM fallback error notice + inline Helium copied banner (XSS-escaped)
    const fallbackReport = {
      ...runReport,
      llmEnhanced: false,
      llmError: '503 <img src=x onerror=alert(1)> timeout',
    };
    const fallbackHtml = renderDreamReportCardHtml(
      fallbackReport,
      'zh',
      false,
      t('zh', 'dream.heliumCopiedBanner')
    );
    expect(fallbackHtml).toContain('本地规则引擎');
    expect(fallbackHtml).toContain('ml-dream-fallback-notice');
    expect(fallbackHtml).toContain('503 &lt;img src=x onerror=alert(1)&gt; timeout');
    expect(fallbackHtml).not.toContain('<img');
    expect(fallbackHtml).toContain('ml-dream-helium-inline');
    expect(fallbackHtml).toContain('/memloom-dream');

    const zhSample = getObservationalSampleConversation('zh');
    const enSample = getObservationalSampleConversation('en');
    expect(zhSample.sessionId).toBe('debug-k8s-oom-demo');
    expect(zhSample.transcript.split('\n').length).toBeGreaterThanOrEqual(8);
    expect(enSample.transcript.split('\n').length).toBeGreaterThanOrEqual(8);

    // Shared Dream lock banner helper used by both Memories and Wiki views
    expect(renderDreamLockBannerHtml(null, 'zh', false, false)).toBe('');
    const activeLock = {
      lockId: 'lock-1',
      mode: 'helium' as const,
      trigger: 'manual' as const,
      owner: 'mcp-app-ui',
      acquiredAt: new Date(Date.now() - 12_000).toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const lockZh = renderDreamLockBannerHtml(activeLock, 'zh', false, false);
    expect(lockZh).toContain('ml-dream-lock-banner');
    expect(lockZh).toContain('AI 深度');
    expect(lockZh).toContain('data-force-unlock-dream="1"');
    expect(lockZh).not.toContain('data-cancel-unlock-dream');

    const lockConfirmEn = renderDreamLockBannerHtml(
      { ...activeLock, mode: 'rule' },
      'en',
      true,
      true
    );
    expect(lockConfirmEn).toContain('Local Rule');
    expect(lockConfirmEn).toContain('data-cancel-unlock-dream="1"');
    expect(lockConfirmEn).toContain('data-force-unlock-dream="1" disabled');
  });
});

describe('Knowledge Graph Layout, Camera Math & Label Culling (src/mcp-app/graph.ts)', () => {
  it('computes bounded node radii by kind, degree, and recall count', () => {
    const rSmall = computeNodeRadius(0, 0, 'memory');
    const rHub = computeNodeRadius(12, 20, 'memory');
    const rScope = computeNodeRadius(6, 0, 'scope');
    const rTag = computeNodeRadius(4, 0, 'tag');

    expect(rSmall).toBeGreaterThanOrEqual(5);
    expect(rHub).toBeGreaterThan(rSmall);
    expect(rHub).toBeLessThanOrEqual(11.5);
    expect(rScope).toBeGreaterThanOrEqual(8);
    expect(rScope).toBeLessThanOrEqual(13);
    expect(rTag).toBeGreaterThanOrEqual(5.8);
  });

  it('maintains world-coordinate invariance under cursor-anchored zooming', () => {
    const cam = { x: 400, y: 300, scale: 1 };
    const sx = 520;
    const sy = 210;
    const worldBefore = screenToWorld(sx, sy, cam);
    const zoomed = zoomCameraAt(cam, sx, sy, 1.5);
    const screenAfter = worldToScreen(worldBefore.x, worldBefore.y, zoomed);

    expect(zoomed.scale).toBeCloseTo(1.5, 5);
    expect(screenAfter.x).toBeCloseTo(sx, 4);
    expect(screenAfter.y).toBeCloseTo(sy, 4);
  });

  it('frames arbitrary node clouds cleanly inside viewport bounds with computeFitCamera', () => {
    const nodes = [
      { x: -200, y: -100, radius: 10 },
      { x: 300, y: 150, radius: 12 },
    ];
    const cam = computeFitCamera(nodes, 1000, 700, 60, 0);
    for (const n of nodes) {
      const sp = worldToScreen(n.x, n.y, cam);
      expect(sp.x).toBeGreaterThanOrEqual(40);
      expect(sp.x).toBeLessThanOrEqual(960);
      expect(sp.y).toBeGreaterThanOrEqual(40);
      expect(sp.y).toBeLessThanOrEqual(660);
    }
  });

  it('runs deterministic force layout with finite coordinates and collision separation', () => {
    const sampleNodes: GraphCanvasNode[] = [
      { id: 'a', kind: 'memory', title: 'Alpha', type: 'decision', scope: 'work', degree: 2, cluster: 'work' },
      { id: 'b', kind: 'memory', title: 'Beta', type: 'lesson', scope: 'work', degree: 2, cluster: 'work' },
      { id: 'c', kind: 'memory', title: 'Gamma', type: 'fact', scope: 'personal', degree: 1, cluster: 'personal' },
      { id: 'd', kind: 'memory', title: 'Delta', type: 'note', scope: 'personal', degree: 1, cluster: 'personal' },
    ];
    const sampleEdges: GraphCanvasEdge[] = [
      { source: 'a', target: 'b', kind: 'supersedes', weight: 1 },
      { source: 'b', target: 'c', kind: 'semantic', weight: 0.7 },
      { source: 'c', target: 'd', kind: 'link', weight: 0.9 },
    ];

    const run1 = layoutGraph(sampleNodes, sampleEdges, { iterations: 80 });
    const run2 = layoutGraph(sampleNodes, sampleEdges, { iterations: 80 });

    expect(run1.simNodes).toHaveLength(4);
    for (let i = 0; i < run1.simNodes.length; i++) {
      const n1 = run1.simNodes[i]!;
      const n2 = run2.simNodes[i]!;
      expect(Number.isFinite(n1.x)).toBe(true);
      expect(Number.isFinite(n1.y)).toBe(true);
      expect(n1.x).toBeCloseTo(n2.x, 5);
      expect(n1.y).toBeCloseTo(n2.y, 5);
    }

    // Verify nodes do not stack on top of each other
    for (let i = 0; i < run1.simNodes.length; i++) {
      for (let j = i + 1; j < run1.simNodes.length; j++) {
        const a = run1.simNodes[i]!;
        const b = run1.simNodes[j]!;
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        expect(dist).toBeGreaterThan(a.radius + b.radius);
      }
    }

    // Hit-test finds exact node at its computed coordinates
    const target = run1.simNodes[0]!;
    expect(findNodeAtPoint(run1.simNodes, target.x, target.y, 4)?.id).toBe(target.id);
    expect(findNodeAtPoint(run1.simNodes, 99999, 99999, 4)).toBeNull();
  });

  it('computes 1-hop and 2-hop neighborhoods and culls overlapping labels cleanly', () => {
    const edges = [
      { source: 'n1', target: 'n2' },
      { source: 'n2', target: 'n3' },
      { source: 'n3', target: 'n4' },
    ];
    expect(buildAdjacencyMap(edges).get('n2')).toEqual(new Set(['n1', 'n3']));
    expect(getNeighborhood('n1', edges, 1)).toEqual(new Set(['n1', 'n2']));
    expect(getNeighborhood('n1', edges, 2)).toEqual(new Set(['n1', 'n2', 'n3']));

    const accepted = cullOverlappingLabels([
      { id: 'high', x: 100, y: 100, width: 80, height: 16, priority: 100 },
      { id: 'overlap', x: 120, y: 104, width: 80, height: 16, priority: 10 },
      { id: 'far', x: 300, y: 200, width: 80, height: 16, priority: 5 },
    ]);
    expect(accepted.has('high')).toBe(true);
    expect(accepted.has('overlap')).toBe(false);
    expect(accepted.has('far')).toBe(true);

    // Label-vs-node circle collision flips to altY when free, or culls when blocked
    const flipBox = { id: 'n1', x: 100, y: 120, altY: 70, width: 80, height: 16, priority: 50 };
    const blockedBox = { id: 'n2', x: 200, y: 120, altY: 120, width: 80, height: 16, priority: 40 };
    const acceptedWithNodes = cullOverlappingLabels([flipBox, blockedBox], 4, [
      { id: 'otherA', x: 130, y: 126, r: 10 },
      { id: 'otherB', x: 230, y: 126, r: 10 },
    ]);
    expect(acceptedWithNodes.has('n1')).toBe(true);
    expect(flipBox.y).toBe(70);
    expect(acceptedWithNodes.has('n2')).toBe(false);

    expect(truncateLabel('这是一个非常长的中文架构决策标题用于验证截断效果', 16).endsWith('…')).toBe(true);
    expect(truncateLabel('Short', 16)).toBe('Short');

    const zhSample = createSampleGraphData('zh');
    const enSample = createSampleGraphData('en');
    expect(zhSample.nodes.length).toBeGreaterThanOrEqual(8);
    expect(zhSample.edges.length).toBeGreaterThanOrEqual(8);
    expect(enSample.nodes.length).toBe(zhSample.nodes.length);
  });
});

describe('v0.11 Anti-Bloat Governance, Feature Switches, Health Watermarks & Web UI Audit', () => {
  it('supports all 9 memory types across i18n, CSS tokens, and governance helpers', () => {
    expect(getTypeLabel('zh', 'rule')).toBe('规则');
    expect(getTypeLabel('en', 'rule')).toBe('Rule');
    expect(getTypeLabel('zh', 'postmortem')).toBe('复盘');
    expect(getTypeLabel('en', 'postmortem')).toBe('Postmortem');
    expect(getTypeLabel('zh', 'working')).toBe('工作态');
    expect(getTypeLabel('en', 'working')).toBe('Working');

    expect(parseKeywordInput('K8s, 内存泄漏，k8s, OOMKilled')).toEqual([
      'K8s',
      '内存泄漏',
      'OOMKilled',
    ]);
    expect(
      parseAnchorInput('  kubectl logs --previous  \n\nExit Code 137\nkubectl logs --previous')
    ).toEqual(['kubectl logs --previous', 'Exit Code 137']);

    const now = Date.parse('2026-12-25T00:00:00Z');
    expect(isMemoryExpired(undefined, now)).toBe(false);
    expect(isMemoryExpired('2026-12-20T00:00:00Z', now)).toBe(true);
    expect(isMemoryExpired('2026-12-30T00:00:00Z', now)).toBe(false);
  });

  it('renders Health Watermarks, Dream Circuit Breaker (healthy vs broken/backed-off), and 6 Unified Feature Switches with XSS safety', () => {
    const health = {
      activeCount: 40,
      inboxCount: 5,
      supersededCount: 3,
      archivedCount: 12,
      needsReviewCount: 2,
      expiredCount: 1,
      decayExemptCount: 9,
      totalHits: 80,
      totalPrefetches: 50,
      totalReads: 20,
      prefetchExpansionRatio: 0.4,
      zeroHit30dCount: 10,
      zeroHit30dRatio: 0.25,
      hotCount30d: 30,
      coldCount30d: 10,
      memoryMdLines: 180,
      memoryMdBytes: 4200,
    };

    const healthyCircuit = {
      agentCircuitBroken: false,
      consecutiveAgentFailures: 0,
      maxConsecutiveFailures: 3,
      runsInLast7Days: 0,
      maxRunsPerWeek: 1,
      lastSemanticQueueCount: 4,
    };

    const healthyHtml = renderHealthAndCircuitStripHtml({
      health,
      circuit: healthyCircuit,
      zeroTokenMode: false,
      pinnedCountFallback: 6,
      lang: 'zh',
    });
    expect(healthyHtml).toContain('180 / 200 行');
    expect(healthyHtml).toContain('25%');
    expect(healthyHtml).toContain('40%');
    expect(healthyHtml).toContain('正常');
    expect(healthyHtml).not.toContain('data-reset-dream-circuit');

    const brokenHtml = renderHealthAndCircuitStripHtml({
      health,
      circuit: {
        ...healthyCircuit,
        agentCircuitBroken: true,
        consecutiveAgentFailures: 3,
        agentCircuitBrokenReason: 'Timeout <script>alert(1)</script>',
      },
      zeroTokenMode: true,
      lang: 'en',
    });
    expect(brokenHtml).toContain('Zero-Token Kill Switch Active');
    expect(brokenHtml).toContain('Circuit Broken');
    expect(brokenHtml).toContain('data-reset-dream-circuit="1"');
    expect(brokenHtml).toContain('Reset Circuit');
    expect(brokenHtml).not.toContain('<script>');
    expect(brokenHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const switchesHtml = renderFeatureSwitchesCardHtml({
      switches: {
        zeroTokenMode: true,
        sessionStartInject: false,
        turnPrefetch: true,
        autoCapture: false,
        ruleDream: true,
        agentDream: true,
        effectiveAgentDream: false,
        triageLlm: true,
        effectiveTriageLlm: false,
      },
      zeroTokenMode: true,
      lang: 'zh',
    });
    for (const key of [
      'sessionStartInject',
      'turnPrefetch',
      'autoCapture',
      'ruleDream',
      'agentDream',
      'triageLlm',
    ]) {
      expect(switchesHtml).toContain(`data-toggle-switch="${key}"`);
    }
    expect(switchesHtml).toContain('0-Token 模式');
    expect(switchesHtml).toContain('已被 0-Token 模式强制禁用');

    // Lock mode 'agent' renders as AI Deep (not Local Rule)
    const agentLockHtml = renderDreamLockBannerHtml(
      {
        lockId: 'lock-agent',
        mode: 'agent',
        trigger: 'auto',
        acquiredAt: new Date(Date.now() - 5000).toISOString(),
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      'en',
      false,
      false
    );
    expect(agentLockHtml).toContain('AI Deep');
    expect(agentLockHtml).not.toContain('Local Rule');

    // Dream report renders archive_expired, semanticQueue, and XSS-escaped rolledBack notice
    const ruleReportHtml = renderDreamReportCardHtml(
      {
        ranAt: '2026-12-25T00:00:00Z',
        dryRun: false,
        skipped: false,
        scannedMemories: 15,
        normalizedDates: 0,
        duplicatePairsFound: 0,
        mergesApplied: 0,
        conflictsDetected: 0,
        memoryMdLines: 40,
        wikiPagesCompiled: [],
        summary: 'Stage 1 done',
        durationMs: 25,
        stage: 'rule',
        rolledBack: true,
        rollbackReason: '<img src=x onerror=alert(1)>',
        semanticQueue: [
          {
            kind: 'needs_review',
            memoryIds: ['mem-rev-1'],
            scope: 'global',
            reason: 'User flagged for review',
          },
        ],
        actions: [
          {
            type: 'archive_expired',
            applied: true,
            memoryIds: ['mem-exp-1'],
            description: 'Auto-archived expired working memory',
          },
        ],
      },
      'en',
      false
    );
    expect(ruleReportHtml).toContain('Expired Items Auto-Archived (1)');
    expect(ruleReportHtml).toContain('Queued for Stage 2 Semantic Review (1)');
    expect(ruleReportHtml).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(ruleReportHtml).not.toContain('<img');
  });

  it('renders syntactically valid unified Web UI HTML/JS with all 9 memory types, governance fields, feature switches, health watermarks, and circuit breaker actions', async () => {
    const html = renderWebUI('test-token');
    expect(html).toContain('window.__MEMLOOM_BOOTSTRAP__=');
    expect(html).toContain('mode:"http"');
    expect(html).toContain('/api/mcp-tool');
    expect(html).toContain('ml-type-rule');
    expect(html).toContain('ml-type-postmortem');
    expect(html).toContain('ml-type-working');
    expect(html).toContain('edit-keywords');
    expect(html).toContain('edit-anchors');
    expect(html).toContain('edit-pinned');
    expect(html).toContain('edit-needs-review');
    expect(html).toContain('edit-expires');
    expect(html).toContain('create-keywords');
    expect(html).toContain('create-anchors');
    expect(html).toContain('create-pinned');
    expect(html).toContain('create-needs-review');
    expect(html).toContain('create-expires');
    expect(html).toContain('data-toggle-switch');
    expect(html).toContain('data-reset-dream-circuit');
    expect(html).toContain('data-open-flag-review');
    expect(html).toContain('data-clear-review');
    expect(html).toContain('data-run-dream="rule"');

    // Parse every inline <script> strictly with JS Function constructor to guarantee ZERO syntax errors
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const m of scripts) {
      expect(() => new Function(m[1]!)).not.toThrow();
    }

    // Verify bundled MCP App also includes all governance & switch markers
    const bundleHtml = await fs.readFile(path.join(ROOT_DIR, 'dist', 'mcp', 'app.html'), 'utf8');
    expect(bundleHtml).toContain('ml-type-rule');
    expect(bundleHtml).toContain('ml-type-postmortem');
    expect(bundleHtml).toContain('ml-type-working');
    expect(bundleHtml).toContain('data-toggle-switch');
    expect(bundleHtml).toContain('data-reset-dream-circuit');
    expect(bundleHtml).toContain('data-open-flag-review');
    expect(bundleHtml).toContain('data-clear-review');
    expect(bundleHtml).toContain('data-run-dream="rule"');
    // Two-stage AutoDream Settings form fields (legacy 3-input form replaced)
    expect(bundleHtml).toContain('ruleMinCooldownHours');
    expect(bundleHtml).toContain('ruleMinDaysSinceLast');
    expect(bundleHtml).toContain('ruleMinNewOrDirtyItems');
    expect(bundleHtml).toContain('agentMinCooldownHours');
    expect(bundleHtml).toContain('agentMaxRunsPerWeek');
    expect(bundleHtml).toContain('agentMinSemanticItems');
    expect(bundleHtml).toContain('agentMaxItemsPerRun');
    expect(bundleHtml).toContain('Step-4');
    expect(bundleHtml).not.toContain('ml-auto-min-hours');
    expect(bundleHtml).not.toContain('ml-auto-min-changes');
    expect(bundleHtml).not.toContain('ml-auto-min-questions');
  });
});

describe('UX, Race-Guard & Narrow-Pane Audit Regressions', () => {
  it('computes smooth, clamped wheel/trackpad zoom factors and ignores horizontal swipes (deltaY=0)', () => {
    // Horizontal trackpad swipes & invalid values must never zoom
    expect(computeWheelZoomFactor(0)).toBe(1);
    expect(computeWheelZoomFactor(-0)).toBe(1);
    expect(computeWheelZoomFactor(0.005)).toBe(1);
    expect(computeWheelZoomFactor(Number.NaN)).toBe(1);
    expect(computeWheelZoomFactor(Number.POSITIVE_INFINITY)).toBe(1);

    // Gentle macOS trackpad scroll up (negative deltaY) zooms in smoothly (< 5% per tick)
    const gentleIn = computeWheelZoomFactor(-4, 0, false);
    expect(gentleIn).toBeGreaterThan(1);
    expect(gentleIn).toBeLessThan(1.05);

    // Gentle scroll down zooms out smoothly
    const gentleOut = computeWheelZoomFactor(4, 0, false);
    expect(gentleOut).toBeLessThan(1);
    expect(gentleOut).toBeGreaterThan(0.95);

    // Extreme scroll deltas stay safely clamped to [0.75, 1.35]
    expect(computeWheelZoomFactor(-5000, 0, true)).toBeCloseTo(1.35, 5);
    expect(computeWheelZoomFactor(5000, 0, true)).toBeCloseTo(0.75, 5);

    // Line-mode mouse wheel (deltaMode=1) produces meaningful zoom step
    const lineIn = computeWheelZoomFactor(-3, 1, false);
    expect(lineIn).toBeGreaterThan(1.05);
    expect(lineIn).toBeLessThanOrEqual(1.35);
  });

  it('keeps narrow Side Pane (320px-420px) CSS overflow guards in MCP App stylesheet', async () => {
    const css = await fs.readFile(path.join(ROOT_DIR, 'src', 'mcp-app', 'styles.css'), 'utf8');
    expect(css).toContain('minmax(min(280px, 100%), 1fr)');
    expect(css).toContain('max-width: calc(100vw - 24px)');
    expect(css).toMatch(/@media\s*\(max-width:\s*440px\)[\s\S]*?\.ml-mem-list-bar[\s\S]*?flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.ml-inbox-split \.ml-inbox-list-pane[\s\S]*?min-width:\s*0/);
  });

  it('guards unified frontend modules and Web UI against out-of-order search races and double-submits', async () => {
    const actionsSrc = await fs.readFile(path.join(ROOT_DIR, 'src', 'mcp-app', 'modules', 'actions-data.ts'), 'utf8');
    const stateSrc = await fs.readFile(path.join(ROOT_DIR, 'src', 'mcp-app', 'modules', 'state.ts'), 'utf8');
    const formsSrc = await fs.readFile(path.join(ROOT_DIR, 'src', 'mcp-app', 'modules', 'events-forms.ts'), 'utf8');
    expect(actionsSrc).toContain('let searchRequestSeq = 0;');
    expect(actionsSrc).toContain('if (seq !== searchRequestSeq) return;');
    expect(stateSrc).toContain('crudBusy: boolean;');
    expect(formsSrc).toContain('if (state.crudBusy) return;');

    const webHtml = renderWebUI('test-token');
    expect(webHtml).toContain('window.__MEMLOOM_BOOTSTRAP__=');
    expect(webHtml).toContain('data-nav="memories"');
    expect(webHtml).toContain('data-nav="organize"');
    // Strict JS syntax check across all inline scripts
    const scripts = [...webHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const m of scripts) {
      expect(() => new Function(m[1]!)).not.toThrow();
    }
  });

  it('renders wiki audit cards without empty Before boxes, humanizes dead-file-link in dry-run preview, and resolves titles', () => {
    // 1. Wiki card without beforeTitle (historical record) must NOT render empty red Before box
    const wikiDetail = {
      runId: 'run-wiki-regression',
      ranAt: '2026-12-25T17:41:29.059Z',
      mode: 'rule' as const,
      model: 'local-rules',
      trigger: 'manual' as const,
      summary: 'Rebuilt handbook pages',
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      toolCalls: 0,
      before: { active: 10, archived: 0, superseded: 0, inbox: 0, wikiPages: 2, memoryMdLines: 20, memoryMdBytes: 800 },
      after: { active: 10, archived: 0, superseded: 0, inbox: 0, wikiPages: 2, memoryMdLines: 20, memoryMdBytes: 800 },
      counts: { added: 0, merged: 0, superseded: 0, archived: 0, cleaned: 0, wiki: 2 },
      changes: [
        {
          id: 'chg-wiki-legacy',
          kind: 'wiki' as const,
          scope: 'global',
          targetId: 'global',
          afterTitle: 'wiki/global.md',
          reason: 'Compiled wiki page wiki/global.md (167 memories)',
        },
        {
          id: 'chg-wiki-recompiled',
          kind: 'wiki' as const,
          scope: 'project:agy-pet',
          targetId: 'project-agy-pet',
          beforeTitle: 'wiki/project-agy-pet.md',
          beforeSummary: '40 lines · 2.1 KB',
          afterTitle: 'wiki/project-agy-pet.md',
          afterSummary: '48 lines · 2.5 KB · 19 memories',
          reason: 'Compiled wiki page wiki/project-agy-pet.md (19 memories)',
        },
      ],
    };

    const legacyOnly = { ...wikiDetail, changes: [wikiDetail.changes[0]!] };
    const legacyHtml = renderOrganizeChangesHtml(legacyOnly, 'all', 'zh', null);
    expect(legacyHtml).not.toContain('ml-org-diff-col is-before');
    expect(legacyHtml).not.toContain('>整理前<');
    expect(legacyHtml).toContain('已重编手册页');
    expect(legacyHtml).toContain('data-open-wiki="global"');
    expect(legacyHtml).toContain('打开手册 ↗');

    const recompiledOnly = { ...wikiDetail, changes: [wikiDetail.changes[1]!] };
    const recompiledHtml = renderOrganizeChangesHtml(recompiledOnly, 'all', 'zh', null);
    expect(recompiledHtml).toContain('is-wiki-before');
    expect(recompiledHtml).toContain('重编前');
    expect(recompiledHtml).toContain('40 lines · 2.1 KB');
    expect(recompiledHtml).toContain('重编后');
    expect(recompiledHtml).toContain('48 lines · 2.5 KB · 19 memories');
    expect(recompiledHtml).toContain('data-open-wiki="project-agy-pet"');

    // 2. Humanize internal reviewReason codes in ZH & EN, preserving custom text
    expect(formatReviewReason('dead-file-link', 'zh')).toContain('失效的本地文件链接');
    expect(formatReviewReason('truncated-content', 'zh')).toContain('截断标记');
    expect(formatReviewReason('truncated-content; dead-file-link', 'zh')).toContain('失效的本地文件链接');
    expect(formatReviewReason('dead-file-link', 'en')).toContain('Broken local file link');
    expect(formatReviewReason('Custom manual note', 'zh')).toBe('Custom manual note');

    // 3. Dry-run preview semanticQueue displays titles (explicit or titleById fallback), kind badges, humanized reasons, and >6 overflow hint
    const titleLookup = new Map<string, string>([['mem-fallback-2', 'Fallback Title From Catalog']]);
    const queueItems = Array.from({ length: 8 }, (_, idx) => ({
      kind: 'needs_review' as const,
      memoryIds: [idx === 1 ? 'mem-fallback-2' : `mem-dead-${idx}`],
      ...(idx === 1 ? {} : { titles: [`Broken Link Memory #${idx}`] }),
      scope: 'project:agy-pet',
      reason: idx === 0 ? 'dead-file-link' : idx === 1 ? 'truncated-content; dead-file-link' : 'dead-file-link',
    }));
    const previewHtml = renderDreamReportCardHtml(
      {
        ranAt: '2026-12-25T17:41:29.059Z',
        dryRun: true,
        skipped: false,
        scannedMemories: 50,
        normalizedDates: 0,
        duplicatePairsFound: 0,
        mergesApplied: 0,
        conflictsDetected: 0,
        memoryMdLines: 57,
        wikiPagesCompiled: [],
        actions: [],
        summary: 'Dry run preview',
        durationMs: 120,
        semanticQueue: queueItems,
      },
      'zh',
      false,
      null,
      titleLookup
    );
    expect(previewHtml).toContain('Broken Link Memory #0');
    expect(previewHtml).toContain('Fallback Title From Catalog');
    expect(previewHtml).toContain('失效的本地文件链接');
    expect(previewHtml).toContain('待复核');
    expect(previewHtml).not.toContain('>dead-file-link<');
    expect(previewHtml).toContain('仅展示前 6 条，共 8 条待语义处理');
  });
});

describe('Plan B Engineering Audit Scoreboard Console (src/mcp-app/views/scoreboard.ts)', () => {
  const makeScoreboard = (overrides: Partial<VaultScoreboard> = {}): VaultScoreboard => ({
    computedAt: '2026-12-28T10:00:00Z',
    totalScore: 82,
    deltaFromPrevious: 5,
    dimensions: [
      { key: 'cleanliness', score: 25, maxScore: 30, hint: 'MEMORY.md 160/200 行' },
      { key: 'trust', score: 21, maxScore: 25, hint: '2 条待复核' },
      { key: 'activity', score: 20, maxScore: 25, hint: '30 天零命中 18%' },
      { key: 'efficiency', score: 16, maxScore: 20, hint: '采纳率 64.5%' },
    ],
    trend: [
      { ranAt: '2026-12-21T10:00:00Z', label: '12/21', score: 68 },
      { ranAt: '2026-12-22T10:00:00Z', label: '12/22', score: 71 },
      { ranAt: '2026-12-23T10:00:00Z', label: '12/23', score: 74 },
      { ranAt: '2026-12-24T10:00:00Z', label: '12/24', score: 73 },
      { ranAt: '2026-12-25T10:00:00Z', label: '12/25', score: 77 },
      { ranAt: '2026-12-26T10:00:00Z', label: '12/26', score: 79 },
      { ranAt: '2026-12-28T10:00:00Z', label: '12/28', score: 82 },
    ],
    goldenEval: {
      available: true,
      recallAt3: 92.5,
      mrr: 0.86,
      anchorHit: 88.0,
      crossScopeZeroLeak: 100.0,
      totalCases: 24,
      ranAt: '2026-12-28T09:50:00Z',
    },
    prefetch: {
      windowDays: 30,
      totalRounds: 42,
      skippedRounds: 10,
      abstainRate: 23.8,
      injectedItems: 80,
      adoptedItems: 52,
      adoptionRate: 65.0,
      avgTokensPerInjectedRound: 310,
      correctedCount: 2,
      correctionRate: 2.5,
    },
    deductions: [
      {
        id: 'ded-1',
        category: 'cleanliness',
        title: 'MEMORY.md 接近上限',
        symptom: '当前 192 行，建议压缩低频条目',
        gain: 5,
        scope: 'global',
        actionKind: 'compress_memory_md',
      },
      {
        id: 'ded-2',
        category: 'efficiency',
        title: '高频空放条目 <script>alert(1)</script>',
        symptom: '注入 12 次仅展开 0 次',
        gain: 4,
        scope: 'project:memloom',
        actionKind: 'bound_waste',
        memoryIds: ['mem-w1', 'mem-w2'],
      },
    ],
    wasteTop: [
      {
        id: 'mem-w1',
        title: 'Old Redis Config',
        scope: 'project:memloom',
        injected: 14,
        expanded: 0,
        adoptionRate: 0,
        pinned: false,
        needsReview: true,
      },
      {
        id: 'mem-w2',
        title: 'Global Styling Note',
        scope: 'global',
        injected: 9,
        expanded: 1,
        adoptionRate: 11,
        pinned: false,
        needsReview: false,
      },
    ],
    aceTop: [
      {
        id: 'mem-a1',
        title: 'SQLite FTS5 Rule',
        scope: 'project:memloom',
        injected: 20,
        expanded: 18,
        adoptionRate: 90,
        pinned: true,
        needsReview: false,
      },
      {
        id: 'mem-a2',
        title: 'PR Review Checklist',
        scope: 'global',
        injected: 11,
        expanded: 8,
        adoptionRate: 73,
        pinned: false,
        needsReview: false,
      },
    ],
    scopes: ['global', 'project:memloom'],
    ...overrides,
  });

  const assertSvgMinTextSize12 = (html: string) => {
    const svgMatch = html.match(/<svg[\s\S]*?<\/svg>/);
    expect(svgMatch).not.toBeNull();
    const fontSizes = [...svgMatch![0].matchAll(/font-size="([^"]+)"/g)].map((m) => Number(m[1]));
    expect(fontSizes.length).toBeGreaterThan(0);
    for (const fsVal of fontSizes) {
      expect(fsVal).toBeGreaterThanOrEqual(12);
    }
  };

  it('renders total score, 4 weighted dimension bars, golden eval strip, and 7-run SVG sparkline with >=12px labels', () => {
    const html = renderScoreboardAuditConsoleHtml({
      scoreboard: makeScoreboard(),
      activeTab: 'deductions',
      scopeFilter: 'all',
      lang: 'zh',
    });

    expect(html).toContain('ml-sb-top-grid');
    expect(html).toContain('>82<');
    expect(html).toContain('+5');
    expect(html).toContain('data-sb-dim="cleanliness"');
    expect(html).toContain('data-sb-dim="trust"');
    expect(html).toContain('data-sb-dim="activity"');
    expect(html).toContain('data-sb-dim="efficiency"');
    expect(html).toContain('25 / 30');
    expect(html).toContain('21 / 25');
    expect(html).toContain('20 / 25');
    expect(html).toContain('16 / 20');
    expect(html).toContain('采纳 65.0%');
    expect(html).toContain('节流 23.8%');
    expect(html).toContain('均值 310 tok');
    expect(html).toContain('92.5%');
    expect(html).toContain('0.86');
    expect(html).toContain('88.0%');
    expect(html).toContain('100.0%');
    expect(html).toContain('data-sb-eval="1"');
    expect(html).toContain('重新跑分');

    // SVG multi-point sparkline uses CSS vars and >= 12px text
    expect(html).toContain('<polyline');
    expect(html).toContain('var(--accent)');
    assertSvgMinTextSize12(html);

    // Desktop table + mobile stacked cards + data-sb-action + zero inline handlers + XSS escape
    expect(html).toContain('ml-sb-table-desktop');
    expect(html).toContain('ml-sb-table-mobile');
    expect(html).toContain('data-sb-action="compress_memory_md"');
    expect(html).toContain('data-sb-action="bound_waste"');
    expect(html).toContain('data-sb-memory-ids="mem-w1,mem-w2"');
    expect(html).toContain('data-wiki-select-memory="mem-w1"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
  });

  it('handles 0-point and 1-point trend sparklines and !goldenEval.available empty state cleanly', () => {
    const emptyHtml = renderScoreboardAuditConsoleHtml({
      scoreboard: makeScoreboard({
        trend: [],
        goldenEval: { available: false },
      }),
      activeTab: 'deductions',
      scopeFilter: 'all',
      evalBusy: true,
      lang: 'en',
    });
    expect(emptyHtml).toContain('No trend data yet');
    expect(emptyHtml).toContain('No offline golden set run yet');
    expect(emptyHtml).toContain('Evaluating…');
    expect(emptyHtml).toContain('disabled');
    expect(emptyHtml).not.toContain('<polyline');
    assertSvgMinTextSize12(emptyHtml);

    const singleHtml = renderScoreboardAuditConsoleHtml({
      scoreboard: makeScoreboard({
        trend: [{ ranAt: '2026-12-28T10:00:00Z', label: '12/28', score: 82 }],
      }),
      activeTab: 'deductions',
      scopeFilter: 'all',
      lang: 'zh',
    });
    expect(singleHtml).toContain('<circle');
    expect(singleHtml).toContain('当前记录（12/28）');
    expect(singleHtml).not.toContain('<polyline');
    assertSvgMinTextSize12(singleHtml);
  });

  it('filters rows by scope across deductions, waste (bound_single/archive), and top (pin/unpin)', () => {
    const sb = makeScoreboard();

    const dedScoped = renderScoreboardAuditConsoleHtml({
      scoreboard: sb,
      activeTab: 'deductions',
      scopeFilter: 'project:memloom',
      lang: 'zh',
    });
    expect(dedScoped).toContain('扣分审计 (1)');
    expect(dedScoped).toContain('高频空放 (1)');
    expect(dedScoped).toContain('王牌记忆 (1)');
    expect(dedScoped).not.toContain('MEMORY.md 接近上限');
    expect(dedScoped).toContain('data-sb-action="bound_waste"');

    const wasteHtml = renderScoreboardAuditConsoleHtml({
      scoreboard: sb,
      activeTab: 'waste',
      scopeFilter: 'project:memloom',
      actionBusyKey: buildScoreboardActionBusyKey('archive', 'mem-w1'),
      lang: 'zh',
    });
    expect(wasteHtml).toContain('Old Redis Config');
    expect(wasteHtml).not.toContain('Global Styling Note');
    expect(wasteHtml).toContain('data-sb-action="bound_single" data-sb-memory-id="mem-w1"');
    expect(wasteHtml).toContain('data-sb-action="archive" data-sb-memory-id="mem-w1"');
    expect(wasteHtml).toContain('data-wiki-select-memory="mem-w1"');
    expect(wasteHtml).toContain('处理中…');

    const topHtml = renderScoreboardAuditConsoleHtml({
      scoreboard: sb,
      activeTab: 'top',
      scopeFilter: 'all',
      lang: 'zh',
    });
    expect(topHtml).toContain('data-sb-action="unpin" data-sb-memory-id="mem-a1"');
    expect(topHtml).toContain('取消置顶');
    expect(topHtml).toContain('data-sb-action="pin" data-sb-memory-id="mem-a2"');
    expect(topHtml).toContain('置顶');
    expect(topHtml).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
  });

  it('localizes Dream summaries and audit reasons cleanly in zh and distinguishes conflict candidates from flagged hard conflicts', async () => {
    const { localizeDreamSummary, localizeDreamReason } = await import('../src/mcp-app/modules/helpers.js');
    const summary = localizeDreamSummary(
      'Scanned 12 memories (10 active, 2 inbox): 1 date(s) normalized, 2 duplicate pair(s) (1 merged), 1 conflict(s), 0 expired archived, MEMORY.md 42 lines, 3 wiki page(s) compiled.',
      'zh'
    );
    expect(summary).toContain('已扫描 12 条记忆（10 活跃、2 待审）');
    expect(summary).toContain('1 处冲突候选');
    expect(summary).not.toContain('Scanned ');
    expect(summary).not.toContain('conflict(s)');

    expect(localizeDreamReason('Compiled wiki page wiki/global.md (5 memories)', 'zh')).toBe(
      '已编译主题页 wiki/global.md（5 条记忆）'
    );
    expect(t('zh', 'sb.dimHint.activity', { pct: 20, conflict: 0, stale: 0 })).toContain(
      '已标硬冲突'
    );
    expect(t('zh', 'dream.zeroTokenToggleLabel')).toBe('规则整理 · AI 已熔断');
    expect(t('en', 'dream.zeroTokenToggleLabel')).toBe('Rule-only · AI paused');
  });
});
