/**
 * Inbox Triage, Dream Consolidation, Governance, Navigation & Command Palette Actions
 * (`src/mcp-app/modules/actions-governance.ts`).
 */

import type { DreamReport, MemoryType } from '../../types.js';
import { getTypeLabel, type I18nKey } from '../i18n.js';
import {
  filterPaletteActions,
  type AppAcquireDreamLockPayload,
  type AppAnalyzeInboxPayload,
  type AppDreamPayload,
  type AppInboxItem,
  type AppReleaseDreamLockPayload,
  type AppSaveAutomationConfigPayload,
  type AppTriagePayload,
  type AppUndoDreamChangePayload,
  type AppUpdateMemoryPayload,
  type AppView,
  type CommandPaletteAction,
  type DreamLockLike,
  type FeatureSwitchName,
  type GraphViewMode,
} from '../types.js';
import {
  copyText,
  errMsg,
  renderDetailOrAll,
  showToast,
  tr,
} from './dom.js';
import {
  countInboxRecommendations,
  filterAndSortInboxByRecTab,
  filterDreamHistoryRuns,
  getDefaultInboxRecTab,
  resolveInboxBulkActionTargets,
} from './helpers.js';
import { getEffectiveInboxRecTab } from './selectors.js';
import { state, uiHooks } from './state.js';
import { callTool, sendHostMessage } from './transport.js';
import {
  loadBootstrap,
  loadDreamRunDetail,
  loadGraph,
  locateMemoryInGraph,
  restartServer,
  runConnectorIngest,
  runSearch,
  selectMemory,
  setDreamLockState,
  toggleLanguage,
} from './actions-data.js';

export function getLockModeLabel(lock: DreamLockLike): string {
  return lock.mode === 'helium' || lock.mode === 'agent'
    ? tr('dream.lockedMode.helium')
    : tr('dream.lockedMode.rule');
}

export async function handleTriage(
  ids: string[],
  action: 'approve' | 'reject' | 'archive',
  edits?: { title?: string; content?: string; scope?: string; tags?: string[]; type?: MemoryType },
  customToast?: string
): Promise<void> {
  if (ids.length === 0 || state.inboxBusy) return;
  state.inboxBusy = true;
  uiHooks.render();
  try {
    const res = await callTool<AppTriagePayload>('app_triage_inbox', {
      ids,
      action,
      ...(edits ? { edits } : {}),
    });
    const okResults = res.results.filter((r) => r.ok);
    const failedResults = res.results.filter((r) => !r.ok);
    const okCount = okResults.length;
    if (failedResults.length > 0) {
      showToast(
        tr('toast.triagePartialFail', {
          ok: okCount,
          failed: failedResults.length,
          error: failedResults[0]?.error || 'unknown error',
        }),
        true
      );
    } else {
      const msgKey: I18nKey =
        action === 'approve'
          ? 'toast.triageApproved'
          : action === 'archive'
          ? 'toast.triageArchived'
          : 'toast.triageDismissed';
      showToast(customToast ?? tr(msgKey, { count: okCount }));
    }
    const succeededIds = new Set(okResults.map((r) => r.id));
    for (const id of succeededIds) state.inboxSelectedIds.delete(id);
    if (state.inboxEditingId && succeededIds.has(state.inboxEditingId)) {
      state.inboxEditingId = null;
    }
    if (state.inboxViewMode === 'focus' && ids.length === 1) {
      state.inboxFocusDone += 1;
      state.inboxFocusSnippetOpen = false;
    }
    state.graphLoadedOnce = false;
    await loadBootstrap(false);
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.inboxBusy = false;
    uiHooks.render();
  }
}

export async function runInboxAnalyze(): Promise<void> {
  if (state.inboxAnalyzing || state.inboxBusy) return;
  state.inboxAnalyzing = true;
  state.inboxPendingConfirm = null;
  uiHooks.render();
  try {
    const res = await callTool<AppAnalyzeInboxPayload>('app_analyze_inbox', {
      force: true,
      useLlm: true,
    });
    state.inboxItems = res.inboxItems ?? state.inboxItems;
    state.inboxSummary = res.summary ?? null;
    const recCounts = countInboxRecommendations(state.inboxItems);
    if (
      (state.inboxRecTab === 'keep' && recCounts.keep === 0 && recCounts.all > 0) ||
      (state.inboxRecTab === 'discard' && recCounts.discard === 0 && recCounts.all > 0)
    ) {
      state.inboxRecTab = getDefaultInboxRecTab(state.inboxItems);
    }
    const visible = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab);
    if (visible.length > 0 && window.innerWidth >= 860) {
      state.inboxActiveId = visible[0]?.id ?? null;
    }
    const summary = res.summary;
    if (summary?.analyzedBy === 'llm' && summary.model) {
      showToast(
        tr('inbox.toastAnalyzedLlm', {
          model: summary.model,
          keep: summary.keepCount,
          discard: summary.discardCount,
        })
      );
    } else {
      showToast(
        tr('inbox.toastAnalyzedHeuristic', {
          keep: summary?.keepCount ?? recCounts.keep,
          discard: summary?.discardCount ?? recCounts.discard,
        })
      );
    }
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.inboxAnalyzing = false;
    uiHooks.render();
  }
}

export async function executePendingInboxConfirm(): Promise<void> {
  const pending = state.inboxPendingConfirm;
  if (!pending || pending.ids.length === 0 || state.inboxBusy) return;
  const { action, ids } = pending;
  state.inboxPendingConfirm = null;
  await handleTriage(ids, action);
  if (state.inboxViewMode === 'focus') {
    state.inboxFocusDone = 0;
    state.inboxFocusTotal = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab).length;
    state.inboxFocusSnippetOpen = false;
    uiHooks.render();
  }
}

export async function handleBucketBatchTriage(action: 'approve' | 'reject'): Promise<void> {
  const { keepTargets, discardTargets, keepIsSelection, discardIsSelection } =
    resolveInboxBulkActionTargets(state.inboxItems, state.inboxRecTab, state.inboxSelectedIds);
  const targets = action === 'approve' ? keepTargets : discardTargets;
  const isSelection = action === 'approve' ? keepIsSelection : discardIsSelection;
  if (targets.length === 0 || state.inboxBusy) return;
  state.inboxPendingConfirm = {
    action,
    ids: targets.map((i) => i.id),
    isSelection,
  };
  uiHooks.render();
}

export async function mergeInboxIntoActive(item: AppInboxItem): Promise<void> {
  if (!item.similar || state.inboxBusy) return;
  state.inboxBusy = true;
  uiHooks.render();
  try {
    const res = await callTool<AppUpdateMemoryPayload>('app_merge_memory', {
      targetId: item.similar.id,
      content: item.content,
      tags: item.tags,
      strategy: 'append',
      sourceMemoryId: item.id,
    });
    showToast(tr('toast.merged', { title: res.memory.title }));
    state.inboxSelectedIds.delete(item.id);
    if (state.inboxViewMode === 'focus') {
      state.inboxFocusDone += 1;
      state.inboxFocusSnippetOpen = false;
    }
    state.graphLoadedOnce = false;
    await loadBootstrap(false);
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.inboxBusy = false;
    uiHooks.render();
  }
}

export async function forceUnlockDream(): Promise<void> {
  if (state.dreamUnlockBusy) return;
  if (!state.dreamUnlockConfirm) {
    state.dreamUnlockConfirm = true;
    uiHooks.render();
    return;
  }
  state.dreamUnlockBusy = true;
  state.dreamUnlockConfirm = false;
  uiHooks.render();
  try {
    const res = await callTool<AppReleaseDreamLockPayload>('app_release_dream_lock', {
      force: true,
    });
    setDreamLockState(res.dreamLock ?? null);
    showToast(tr('dream.forceUnlockToast'));
    await loadBootstrap(false);
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.dreamUnlockBusy = false;
    uiHooks.render();
  }
}

export async function undoDreamChange(runId: string, changeId: string): Promise<void> {
  if (!runId || !changeId || state.dreamUndoBusyKey) return;
  const busyKey = `${runId}:${changeId}`;
  state.dreamUndoBusyKey = busyKey;
  uiHooks.render();
  try {
    const res = await callTool<AppUndoDreamChangePayload>('app_undo_dream_change', {
      runId,
      changeId,
    });
    if (res.detail) {
      state.dreamRunDetails[runId] = {
        detail: res.detail,
        fallback: false,
      };
    }
    if (res.stats) {
      state.stats = res.stats;
    }
    state.graphLoadedOnce = false;
    showToast(tr(res.restored ? 'org.toast.restored' : 'org.toast.rearchived'));
    uiHooks.render();
    await loadBootstrap(false);
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    if (state.dreamUndoBusyKey === busyKey) {
      state.dreamUndoBusyKey = null;
    }
    uiHooks.render();
  }
}

export async function runDream(
  mergeDuplicates = false,
  useLlm?: boolean,
  dryRun = false,
  stageOpts?: { stage?: 'rule' | 'agent'; ruleOnly?: boolean }
): Promise<DreamReport | null> {
  if (state.dreamBusy) return null;
  if (state.dreamLock) {
    showToast(
      tr('dream.lockedToast', { mode: getLockModeLabel(state.dreamLock) }),
      true
    );
    return null;
  }
  state.dreamBusy = true;
  state.dreamHeliumNotice = null;
  uiHooks.render();
  let report: DreamReport | null = null;
  try {
    const isRuleOnly = stageOpts?.ruleOnly === true || stageOpts?.stage === 'rule';
    const data = await callTool<AppDreamPayload>('app_dream', {
      dryRun,
      force: true,
      compileWiki: true,
      mergeDuplicates,
      autoApplyMerges: mergeDuplicates,
      ...(stageOpts?.stage ? { stage: stageOpts.stage } : {}),
      ...(stageOpts?.ruleOnly !== undefined ? { ruleOnly: stageOpts.ruleOnly } : {}),
      ...(isRuleOnly ? { useLlm: false } : useLlm !== undefined ? { useLlm } : {}),
    });
    report = data.report ?? null;
    if (data.report) {
      state.dreamReport = data.report;
    }
    if (data.dreamState) {
      state.dreamState = data.dreamState;
    }
    if (data.hooksConfig) {
      state.hooksConfig = { ...data.hooksConfig };
    }
    if (data.autoDreamConfig) {
      state.autoDreamConfig = { ...data.autoDreamConfig };
    }
    if (data.switches) {
      state.switches = data.switches;
    }
    if (typeof data.zeroTokenMode === 'boolean') {
      state.zeroTokenMode = data.zeroTokenMode;
    }
    if (data.dreamCircuit) {
      state.dreamCircuit = data.dreamCircuit;
    }
    if (data.health) {
      state.health = data.health;
    }
    if (data.scoreboard !== undefined) {
      state.scoreboard = data.scoreboard ?? null;
    }
    if (Array.isArray(data.dreamHistory)) {
      state.dreamHistory = data.dreamHistory;
      if (!dryRun && data.dreamHistory.length > 0) {
        state.dreamRunDetails = {};
        state.organizeSelectedRunId = data.dreamHistory[0]!.id;
        state.organizeDetailFilter = 'all';
      }
    }
    const nextLock = data.dreamLock ?? data.report?.activeLock ?? null;
    setDreamLockState(nextLock);
    if (data.memoryMd) state.memoryMd = data.memoryMd;
    state.wikiPages = data.wikiPages ?? state.wikiPages;
    state.wikiContentCache = {};
    if (data.stats) {
      state.stats = data.stats;
      if (!data.health && data.stats.health) state.health = data.stats.health;
      if (!data.dreamCircuit && data.stats.dreamCircuit) state.dreamCircuit = data.stats.dreamCircuit;
      if (!data.switches && data.stats.switches) state.switches = data.stats.switches;
    }
    if (data.wikiHandbook) {
      state.wikiHandbook = data.wikiHandbook;
      state.wikiDuplicateGroups = data.wikiHandbook.duplicateGroups ?? [];
    } else if (data.duplicateGroups) {
      state.wikiDuplicateGroups = data.duplicateGroups;
    }
    if (data.report?.skipped && data.report.activeLock) {
      showToast(
        tr('dream.lockedToast', {
          mode: getLockModeLabel(data.report.activeLock),
        }),
        true
      );
    } else if (dryRun) {
      showToast(tr('org.toast.dryRunDone'));
    } else if (isRuleOnly) {
      showToast(tr('circuit.ruleDreamDone'));
    } else if (mergeDuplicates) {
      state.wikiJustMerged = true;
      state.wikiShowDupDetails = false;
      showToast(tr('wiki.toastMergedDupes'));
    } else {
      showToast(tr('toast.dreamDone'));
    }
    if (!dryRun) {
      state.graphLoadedOnce = false;
      await loadBootstrap(false);
      if (state.view === 'organize' && state.organizeSelectedRunId) {
        void loadDreamRunDetail(state.organizeSelectedRunId, true);
      }
    }
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.dreamBusy = false;
    uiHooks.render();
  }
  return report;
}

export async function resetDreamCircuit(): Promise<void> {
  if (state.circuitResetBusy) return;
  state.circuitResetBusy = true;
  uiHooks.render();
  try {
    const res = await callTool<AppDreamPayload>('app_dream', { resetCircuit: true });
    if (res.dreamCircuit) state.dreamCircuit = res.dreamCircuit;
    if (res.dreamState) state.dreamState = res.dreamState;
    if (res.stats) state.stats = res.stats;
    if (res.health) state.health = res.health;
    if (res.scoreboard !== undefined) state.scoreboard = res.scoreboard ?? null;
    if (res.switches) state.switches = res.switches;
    if (typeof res.zeroTokenMode === 'boolean') state.zeroTokenMode = res.zeroTokenMode;
    showToast(tr('circuit.resetToast'));
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.circuitResetBusy = false;
    uiHooks.render();
  }
}

export async function toggleFeatureSwitch(feature: FeatureSwitchName): Promise<void> {
  if (state.switchBusyFeature) return;
  const curSwitches = state.switches ?? state.stats?.switches;
  const currentVal = Boolean(curSwitches?.[feature]);
  const nextVal = !currentVal;
  state.switchBusyFeature = feature;
  uiHooks.render();
  try {
    const res = await callTool<AppSaveAutomationConfigPayload>(
      'app_save_automation_config',
      {
        switches: { [feature]: nextVal },
      }
    );
    if (res.switches) state.switches = res.switches;
    if (typeof res.zeroTokenMode === 'boolean') state.zeroTokenMode = res.zeroTokenMode;
    if (res.dreamCircuit) state.dreamCircuit = res.dreamCircuit;
    if (res.hooksConfig) state.hooksConfig = { ...res.hooksConfig };
    if (res.autoDreamConfig) state.autoDreamConfig = { ...res.autoDreamConfig };
    if (res.dreamState) state.dreamState = res.dreamState;
    if (res.triageLlm) state.triageLlm = { ...res.triageLlm };
    showToast(
      tr('switches.savedToast', {
        name: tr(`switches.${feature}` as I18nKey),
      })
    );
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.switchBusyFeature = null;
    uiHooks.render();
  }
}

export async function setNeedsReviewFlag(
  id: string,
  needsReview: boolean,
  reviewReason?: string
): Promise<void> {
  if (state.flagReviewBusy) return;
  state.flagReviewBusy = true;
  renderDetailOrAll();
  try {
    const res = await callTool<AppUpdateMemoryPayload>('app_update_memory', {
      id,
      needsReview,
      reviewReason: needsReview ? (reviewReason?.trim() || null) : null,
    });
    if (state.detailMemory?.id === id) {
      state.detailMemory = res.memory;
    }
    state.flagReviewOpen = false;
    showToast(tr(needsReview ? 'gov.flaggedToast' : 'gov.clearedReviewToast'));
    await loadBootstrap(false);
    if (state.searchQuery.trim()) await runSearch();
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.flagReviewBusy = false;
    renderDetailOrAll();
  }
}

export async function toggleAutoDreamEnabled(): Promise<void> {
  if (state.automationSaving) return;
  const nextEnabled = !state.autoDreamConfig.enabled;
  state.automationSaving = true;
  uiHooks.render();
  try {
    const res = await callTool<AppSaveAutomationConfigPayload>(
      'app_save_automation_config',
      {
        autoDream: {
          ...state.autoDreamConfig,
          enabled: nextEnabled,
        },
      }
    );
    if (res.hooksConfig) state.hooksConfig = { ...res.hooksConfig };
    if (res.autoDreamConfig) state.autoDreamConfig = { ...res.autoDreamConfig };
    if (res.dreamState) state.dreamState = res.dreamState;
    showToast(
      tr(nextEnabled ? 'dream.autoEnabledToast' : 'dream.autoDisabledToast')
    );
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.automationSaving = false;
    uiHooks.render();
  }
}

export async function runHeliumDeepDream(): Promise<void> {
  if (state.dreamBusy) return;
  if (state.dreamLock) {
    showToast(
      tr('dream.lockedToast', { mode: getLockModeLabel(state.dreamLock) }),
      true
    );
    return;
  }
  if (state.features.canAskAgent) {
    let acquiredLockId: string | null = null;
    try {
      const lockRes = await callTool<AppAcquireDreamLockPayload>(
        'app_acquire_dream_lock',
        {
          mode: 'helium',
          trigger: 'manual',
          owner: 'mcp-app-ui',
        }
      );
      if (!lockRes.acquired) {
        const holder = lockRes.holder ?? lockRes.dreamLock;
        setDreamLockState(holder);
        showToast(
          holder
            ? tr('dream.lockedToast', { mode: getLockModeLabel(holder) })
            : tr('dream.lockedToast', { mode: tr('dream.lockedMode.helium') }),
          true
        );
        uiHooks.render();
        return;
      }
      acquiredLockId = lockRes.lock?.lockId ?? null;
      setDreamLockState(lockRes.lock ?? null);
      uiHooks.render();
    } catch (err: unknown) {
      showToast(errMsg(err), true);
      return;
    }

    try {
      const promptText = acquiredLockId
        ? `/memloom-dream --lock-id ${acquiredLockId}`
        : '/memloom-dream';
      const msgParams = {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: promptText }],
        _meta: { 'com.google.antigravity/message': { target: 'new' } },
      };
      const res = await sendHostMessage(msgParams as Parameters<typeof sendHostMessage>[0]);
      if (!res?.isError) {
        state.dreamHeliumNotice = null;
        showToast(tr('dream.heliumTriggered'));
        uiHooks.render();
        return;
      }
    } catch {
      // Fall back to copying /memloom-dream with inline guidance
    }
    if (acquiredLockId) {
      await callTool<AppReleaseDreamLockPayload>('app_release_dream_lock', {
        lockId: acquiredLockId,
      }).catch(() => undefined);
      setDreamLockState(null);
    }
    await copyText('/memloom-dream', tr('toast.cmdCopied'));
    state.dreamHeliumNotice = tr('dream.heliumCopiedBanner');
    uiHooks.render();
    return;
  }

  if (state.triageLlm.provider !== 'none') {
    const report = await runDream(false, true);
    if (report && !report.llmEnhanced) {
      await copyText('/memloom-dream', tr('toast.cmdCopied'));
      state.dreamHeliumNotice = tr('dream.heliumCopiedBanner');
      uiHooks.render();
    }
    return;
  }

  await copyText('/memloom-dream', tr('toast.cmdCopied'));
  state.dreamHeliumNotice = tr('dream.heliumCopiedBanner');
  uiHooks.render();
}

export function getPaletteActions(): CommandPaletteAction[] {
  const base: CommandPaletteAction[] = [
    {
      id: 'gmode:cluster',
      label: tr('palette.mode.cluster'),
      hint: tr('nav.graph'),
      keywords: 'graph cluster constellation 星团 关系网 图谱',
      category: 'Navigation',
    },
    {
      id: 'gmode:mindmap',
      label: tr('palette.mode.mindmap'),
      hint: tr('nav.graph'),
      keywords: 'graph mindmap tree outline 脑图 层级 思维导图',
      category: 'Navigation',
    },
    {
      id: 'gmode:board',
      label: tr('palette.mode.board'),
      hint: tr('nav.graph'),
      keywords: 'graph board kanban topic 看板 主题 卡片',
      category: 'Navigation',
    },
    {
      id: 'gmode:timeline',
      label: tr('palette.mode.timeline'),
      hint: tr('nav.graph'),
      keywords: 'graph timeline evolution supersedes 时间轴 演进 历史',
      category: 'Navigation',
    },
    {
      id: 'inbox:focus',
      label: tr('palette.inbox.focus'),
      hint: `${state.inboxItems.length}`,
      keywords: 'inbox focus triage fast approve 待确认 专注 快审',
      category: 'Navigation',
    },
    {
      id: 'action:new',
      label: tr('palette.act.new'),
      hint: tr('palette.act.newHint'),
      keywords: 'add create remember new note decision 随手记 新建 记忆',
      category: 'Actions',
    },
    {
      id: 'action:scan-agy',
      label: tr('palette.act.scanAgy'),
      hint: tr('palette.act.scanHint'),
      keywords: 'scan antigravity ingest conversations sync 扫描 对话 抓取',
      category: 'Actions',
    },
    {
      id: 'action:dream',
      label: tr('palette.act.dream'),
      hint: tr('palette.act.dreamHint'),
      keywords: 'dream cleanup consolidate wiki memory.md 整理 摘要 去重',
      category: 'Actions',
    },
    {
      id: 'action:toggle-lang',
      label: tr('palette.act.lang'),
      hint: tr('palette.act.langHint'),
      keywords: 'language lang chinese english i18n 中文 英文 切换语言',
      category: 'Actions',
    },
    {
      id: 'action:restart',
      label: tr('palette.act.restart'),
      hint: tr('palette.act.restartHint'),
      keywords: 'restart reload server supervisor pid 重启 服务 重载',
      category: 'Actions',
    },
    {
      id: 'nav:memories',
      label: tr('palette.nav.memories'),
      hint: tr('palette.cat.nav'),
      keywords: 'memories search browse list 记忆库 搜索',
      category: 'Navigation',
    },
    {
      id: 'nav:inbox',
      label: tr('palette.nav.inbox', { count: state.inboxItems.length }),
      hint: tr('palette.cat.nav'),
      keywords: 'inbox triage approve pending 待确认 审核',
      category: 'Navigation',
    },
    {
      id: 'nav:wiki',
      label: tr('palette.nav.wiki'),
      hint: tr('palette.cat.nav'),
      keywords: 'digest wiki handbook memory.md topics 手册 知识手册 整理 主题',
      category: 'Navigation',
    },
    {
      id: 'nav:import',
      label: tr('palette.nav.import'),
      hint: tr('palette.cat.nav'),
      keywords: 'import local folder pdf docx youdao evernote url 导入 本地目录 有道云笔记',
      category: 'Navigation',
    },
    {
      id: 'nav:organize',
      label: tr('palette.nav.organize'),
      hint: tr('palette.cat.nav'),
      keywords: 'organize audit diff undo restore dream cleanup 整理 审计 恢复 去重',
      category: 'Navigation',
    },
    {
      id: 'nav:settings',
      label: tr('palette.nav.settings'),
      hint: tr('palette.cat.nav'),
      keywords: 'embeddings ollama settings doctor restart language 设置 向量 体检 语言',
      category: 'Navigation',
    },
  ];

  const memActions: CommandPaletteAction[] = state.memories.slice(0, 30).map((m) => ({
    id: `mem:${m.id}`,
    label: m.title,
    hint: `${getTypeLabel(state.lang, m.type)} · ${m.scope}`,
    keywords: `${m.title} ${m.scope} ${m.type} ${getTypeLabel(state.lang, m.type)} ${m.tags.join(' ')}`,
    category: 'Memory',
    memoryId: m.id,
  }));

  return filterPaletteActions([...base, ...memActions], state.paletteQuery);
}

export async function executePaletteAction(action: CommandPaletteAction): Promise<void> {
  state.modal = null;
  state.paletteQuery = '';
  if (action.id.startsWith('gmode:')) {
    const mode = action.id.slice(6) as GraphViewMode;
    switchGraphMode(mode);
    return;
  }
  if (action.id === 'inbox:focus') {
    state.inboxViewMode = 'focus';
    state.inboxViewTouchedByUser = true;
    switchToView('inbox');
    return;
  }
  if (action.id === 'action:new') {
    state.modal = { type: 'create' };
    uiHooks.render();
    return;
  }
  if (action.id === 'action:scan-agy') {
    await runConnectorIngest('antigravity');
    return;
  }
  if (action.id === 'action:dream') {
    switchToView('organize');
    await runDream(false);
    return;
  }
  if (action.id === 'action:toggle-lang') {
    await toggleLanguage();
    return;
  }
  if (action.id === 'action:restart') {
    await restartServer();
    return;
  }
  if (action.id === 'nav:import') {
    switchToView('import', 'add');
    return;
  }
  if (action.id.startsWith('nav:')) {
    const nextView = action.id.slice(4) as AppView;
    switchToView(nextView);
    return;
  }
  if (action.memoryId) {
    if (state.view === 'graph') {
      await locateMemoryInGraph(action.memoryId);
    } else {
      await selectMemory(action.memoryId, true);
    }
  }
}

export function switchGraphMode(mode: GraphViewMode): void {
  const prevMode = state.graphMode;
  state.view = 'graph';
  state.graphMode = mode;
  state.graphDisplayPopoverOpen = false;
  uiHooks.render();
  if (!state.graphSampleMode && (!state.graphLoadedOnce || !state.graphData)) {
    void loadGraph(false);
  } else if (
    mode === 'timeline' &&
    prevMode !== 'timeline' &&
    !state.graphSampleMode &&
    !state.graphIncludeSuperseded
  ) {
    void loadGraph(true);
  }
}

export function switchToView(view: AppView, explicitImportSub?: 'add' | 'inbox'): void {
  const pendingCount = state.stats?.inbox ?? state.inboxItems.length;
  if (view === 'inbox') {
    state.view = 'import';
    state.importSubView = 'inbox';
  } else if (view === 'import') {
    state.view = 'import';
    state.importSubView =
      explicitImportSub ?? (pendingCount > 0 ? 'inbox' : 'add');
  } else {
    state.view = view;
  }
  state.detailMenuOpen = false;
  state.graphDisplayPopoverOpen = false;
  state.memoriesFilterPopoverOpen = false;
  state.inboxConfirmCancel = false;
  if (state.view !== 'graph') {
    state.graphInspectorOpen = false;
  }
  if (
    state.view === 'memories' &&
    !state.selectedId &&
    state.memories.length > 0 &&
    window.innerWidth >= 860
  ) {
    const firstId = state.memories[0]?.id;
    if (firstId) void selectMemory(firstId, false);
  }
  if (
    state.view === 'import' &&
    state.importSubView === 'inbox' &&
    !state.inboxActiveId &&
    state.inboxItems.length > 0 &&
    window.innerWidth >= 860
  ) {
    const firstInbox =
      filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab())[0]?.id ?? null;
    state.inboxActiveId = firstInbox;
  }
  if (state.view === 'organize') {
    state.organizeMobileDetailOpen = false;
    const filteredRuns = filterDreamHistoryRuns(state.dreamHistory, state.organizeRunFilter);
    if (
      filteredRuns.length > 0 &&
      (!state.organizeSelectedRunId ||
        !filteredRuns.some((r) => r.id === state.organizeSelectedRunId))
    ) {
      state.organizeSelectedRunId = filteredRuns[0]!.id;
      state.organizeDetailFilter = 'all';
    }
  }
  uiHooks.render();
  if (state.view === 'graph' && !state.graphSampleMode && (!state.graphLoadedOnce || !state.graphData)) {
    void loadGraph(false);
  }
  if (
    state.view === 'organize' &&
    state.organizeSelectedRunId &&
    !state.dreamRunDetails[state.organizeSelectedRunId]
  ) {
    void loadDreamRunDetail(state.organizeSelectedRunId);
  }
}
