/**
 * Settings Panel & View (`src/mcp-app/views/settings.ts`).
 *
 * Houses General (language, switches, AutoDream thresholds, runtime restart),
 * Embeddings & Triage LLM configuration, and Diagnostics (health, doctor,
 * reindex, prefetch simulator, Observational Memory).
 */

import type { I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml } from '../markdown.js';
import { at, btn, ht, tr } from '../modules/dom.js';
import {
  renderFeatureSwitchesCardHtml,
  renderHealthAndCircuitStripHtml,
} from '../modules/helpers.js';
import { state, type SettingsTab } from '../modules/state.js';
import { renderObservationalPanelHtml } from './observational.js';

export function renderSettingsPanelHtml(): string {
  const status = state.embeddingStatus;
  const presets = state.embeddingPresets;
  const selectedPresetObj = presets.find((p) => p.id === state.selectedPreset);
  const ollama = status?.ollama;
  const pullCmd =
    selectedPresetObj?.installHint ||
    (selectedPresetObj?.provider === 'ollama' ? `ollama pull ${selectedPresetObj.model}` : '');
  const isZh = state.lang === 'zh';

  const tabs: Array<{ id: SettingsTab; labelKey: I18nKey; warn?: boolean }> = [
    { id: 'general', labelKey: 'settings.tab.general' },
    { id: 'embeddings', labelKey: 'settings.tab.embeddings', warn: Boolean(status?.reindexRequired) },
    { id: 'diagnostics', labelKey: 'settings.tab.diagnostics' },
  ];

  let tabBody = '';

  if (state.settingsTab === 'general') {
    const rt = state.runtime;
    const rtLine = rt
      ? tr('settings.runtimeRunning', {
          pid: rt.pid,
          mode: tr(rt.mode === 'supervisor' ? 'settings.modeSupervisor' : 'settings.modeDirect'),
        })
      : tr('settings.runtimeIdle');
    const switchesCardHtml = renderFeatureSwitchesCardHtml({
      switches: state.switches ?? state.stats?.switches,
      zeroTokenMode: state.zeroTokenMode,
      lang: state.lang,
      busyFeature: state.switchBusyFeature,
    });
    const ruleCfg = state.autoDreamConfig.rule ?? {};
    const agentCfg = state.autoDreamConfig.agent ?? {};
    tabBody = `<section class="ml-card"><div class="ml-settings-lang-row"><div><h3 class="ml-card-title" style="margin:0;">${ht('settings.langTitle')}</h3></div><div class="ml-segmented" role="group" aria-label="${at('settings.langTitle')}"><button type="button" class="ml-seg-tab ${isZh ? 'is-active' : ''}" data-toggle-lang="zh">中文</button><button type="button" class="ml-seg-tab ${!isZh ? 'is-active' : ''}" data-toggle-lang="en">English</button></div></div></section>${switchesCardHtml}<section class="ml-card"><h3 class="ml-card-title">${ht('settings.autoTitle')}</h3><p class="ml-card-desc" style="margin-top:4px;margin-bottom:10px;">${ht('settings.autoZeroDisturbHint')}</p><form class="ml-form" id="ml-automation-config-form"><div style="font-size:12px;font-weight:600;color:var(--t2);margin-bottom:2px;">${ht('settings.autoStage1Title')}</div><div class="ml-auto-num-grid"><div class="ml-field"><label class="ml-label" for="ml-auto-rule-cooldown">${ht('settings.autoRuleCooldown')}</label><input class="ml-input" id="ml-auto-rule-cooldown" name="ruleMinCooldownHours" type="number" min="0" max="720" step="1" value="${escapeAttr(String(ruleCfg.minCooldownHours ?? 12))}" /></div><div class="ml-field"><label class="ml-label" for="ml-auto-rule-days">${ht('settings.autoRuleDays')}</label><input class="ml-input" id="ml-auto-rule-days" name="ruleMinDaysSinceLast" type="number" min="0" max="365" step="1" value="${escapeAttr(String(ruleCfg.minDaysSinceLast ?? 3))}" /></div><div class="ml-field"><label class="ml-label" for="ml-auto-rule-items">${ht('settings.autoRuleItems')}</label><input class="ml-input" id="ml-auto-rule-items" name="ruleMinNewOrDirtyItems" type="number" min="1" max="1000" step="1" value="${escapeAttr(String(ruleCfg.minNewOrDirtyItems ?? 10))}" /></div></div><div style="font-size:12px;font-weight:600;color:var(--t2);margin-top:6px;margin-bottom:2px;">${ht('settings.autoStage2Title')}</div><div class="ml-auto-num-grid" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr));"><div class="ml-field"><label class="ml-label" for="ml-auto-agent-cooldown">${ht('settings.autoAgentCooldown')}</label><input class="ml-input" id="ml-auto-agent-cooldown" name="agentMinCooldownHours" type="number" min="0" max="720" step="1" value="${escapeAttr(String(agentCfg.minCooldownHours ?? 24))}" /></div><div class="ml-field"><label class="ml-label" for="ml-auto-agent-weekly-cap">${ht('settings.autoAgentWeeklyCap')}</label><input class="ml-input" id="ml-auto-agent-weekly-cap" name="agentMaxRunsPerWeek" type="number" min="1" max="100" step="1" value="${escapeAttr(String(agentCfg.maxRunsPerWeek ?? 7))}" /></div><div class="ml-field"><label class="ml-label" for="ml-auto-agent-min-queue">${ht('settings.autoAgentMinQueue')}</label><input class="ml-input" id="ml-auto-agent-min-queue" name="agentMinSemanticItems" type="number" min="1" max="1000" step="1" value="${escapeAttr(String(agentCfg.minSemanticItems ?? 5))}" /></div><div class="ml-field"><label class="ml-label" for="ml-auto-agent-max-items">${ht('settings.autoAgentMaxItems')}</label><input class="ml-input" id="ml-auto-agent-max-items" name="agentMaxItemsPerRun" type="number" min="1" max="200" step="1" value="${escapeAttr(String(agentCfg.maxItemsPerRun ?? 25))}" /></div></div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-primary ml-btn-sm" ${state.automationSaving ? 'disabled' : ''}>${escapeHtml(state.automationSaving ? tr('settings.autoSaving') : tr('settings.autoSaveBtn'))}</button></div></form></section><section class="ml-card"><div class="ml-card-inline"><div class="ml-card-inline-head"><h3 class="ml-card-title">${ht('settings.runtimeTitle')}</h3><div class="ml-meta-strip" style="margin-top:4px;"><span class="ml-dot-ok" aria-hidden="true"></span><span>${escapeHtml(rtLine)}</span>${rt?.version ? `<span class="ml-tag">v${escapeHtml(rt.version)}</span>` : ''}</div></div><div class="ml-action-bar">${btn(`data-restart-server="1"${state.restartBusy ? ' disabled' : ''}`, escapeHtml(state.restartBusy ? tr('settings.restarting') : tr('settings.restartBtn')), 'ml-btn-primary ml-btn-sm')}</div></div>${
      state.restartBanner
        ? `<div class="ml-banner ${state.restartBanner.ok ? 'ml-banner-success' : 'ml-banner-danger'}" style="margin-top:10px;margin-bottom:0;" role="${state.restartBanner.ok ? 'status' : 'alert'}"><span>${escapeHtml(state.restartBanner.text)}</span></div>`
        : ''
    }</section>`;
  } else if (state.settingsTab === 'embeddings') {
    const edis = state.embeddingBusy ? ' disabled' : '';
    tabBody = `<section class="ml-card"><div class="ml-view-header is-inline"><div><h3 class="ml-card-title">${ht('settings.embTitle')}</h3><p class="ml-card-desc" style="margin-bottom:0;">${ht('settings.embActive')} <strong>${escapeHtml(status?.preset ?? 'hash-local')}</strong> (${escapeHtml(status?.provider ?? 'local')} · ${escapeHtml(status?.model ?? 'hash-local')}, ${status?.dimensions ?? 256}d)</p></div><div class="ml-action-bar">${
      status?.reindexRequired
        ? `<span class="ml-badge is-warn">${ht('settings.reindexNeeded')}</span>`
        : `<span class="ml-badge is-success">${ht('settings.indexSynced')}</span>`
    }${
      ollama
        ? `<span class="ml-badge ${ollama.reachable ? 'is-success' : ''}">${escapeHtml(ollama.reachable ? tr('settings.ollamaOnline', { count: ollama.models.length }) : tr('settings.ollamaOffline'))}</span>`
        : ''
    }${btn(`data-refresh-embeddings="1"${edis}`, ht('settings.probeOllama'))}</div></div>${
      status?.fallbackActive
        ? `<div class="ml-banner ml-banner-warn"><span>${ht('settings.fallbackActive', { reason: status.fallbackReason || tr('settings.fallbackDefault') })}</span></div>`
        : ''
    }<div class="ml-preset-grid" style="margin-top:12px;">${presets
      .map((p) => {
        const isSelected = p.id === state.selectedPreset;
        const isInstalled =
          p.provider === 'ollama' &&
          ollama?.reachable &&
          ollama.models.some((m) => m === p.model || m.startsWith(`${p.model}:`));
        return `<button type="button" class="ml-preset-card ${isSelected ? 'is-selected' : ''}" data-select-preset="${escapeAttr(p.id)}"><div class="ml-preset-head"><span class="ml-preset-name">${escapeHtml(p.label)}</span>${
          p.bilingualRecommended || isInstalled
            ? `<span class="ml-preset-badges">${p.bilingualRecommended ? `<span class="ml-badge is-info">${ht('settings.bilingualRec')}</span>` : ''}${isInstalled ? `<span class="ml-badge is-success">${ht('settings.modelReady')}</span>` : ''}</span>`
            : ''
        }</div><div class="ml-preset-desc">${escapeHtml(p.description)}</div><div class="ml-preset-meta">${escapeHtml(p.model)} · ${p.dimensions}d</div></button>`;
      })
      .join('')}</div>${
      pullCmd
        ? `<div class="ml-preset-cmd" style="margin-top:10px;"><span>${escapeHtml(pullCmd)}</span>${btn(`data-copy-text="${escapeAttr(pullCmd)}"`, ht('detail.copyCode'))}</div>`
        : ''
    }${
      selectedPresetObj &&
      (selectedPresetObj.id === 'custom' ||
        selectedPresetObj.provider === 'openai' ||
        selectedPresetObj.provider === 'ollama')
        ? `<div class="ml-form-row" style="margin-top:12px;"><div class="ml-field"><label class="ml-label" for="ml-emb-model">${ht('settings.modelLabel')}</label><input class="ml-input" id="ml-emb-model" value="${escapeAttr(state.customModel || selectedPresetObj.model)}" /></div><div class="ml-field"><label class="ml-label" for="ml-emb-endpoint">${ht('settings.endpointLabel')}</label><input class="ml-input" id="ml-emb-endpoint" value="${escapeAttr(state.customEndpoint || selectedPresetObj.endpoint || '')}" placeholder="http://127.0.0.1:11434" /></div>${
            selectedPresetObj.provider === 'openai' || selectedPresetObj.id === 'custom'
              ? `<div class="ml-field"><label class="ml-label" for="ml-emb-env">${ht('settings.envLabel')}</label><input class="ml-input" id="ml-emb-env" value="${escapeAttr(state.customApiKeyEnv || selectedPresetObj.apiKeyEnv || 'OPENAI_API_KEY')}" placeholder="OPENAI_API_KEY" /></div>`
              : ''
          }</div>`
        : ''
    }<div class="ml-action-bar" style="margin-top:14px;">${btn(`data-save-embedding="1"${edis}`, escapeHtml(state.embeddingBusy ? tr('settings.savingReindex') : tr('settings.saveReindex')), 'ml-btn-primary ml-btn-sm')}${btn(`data-test-embedding="1"${edis}`, ht('settings.testEmb'))}</div>${
      state.embeddingTestResult
        ? `<div class="ml-banner ${state.embeddingTestResult.ok ? 'ml-banner-success' : 'ml-banner-danger'}" style="margin-top:10px;margin-bottom:0;"><span>${escapeHtml(
            state.embeddingTestResult.ok
              ? tr('settings.embTestOk', {
                  provider: state.embeddingTestResult.provider,
                  model: state.embeddingTestResult.model,
                  dims: state.embeddingTestResult.dimensions,
                  ms: state.embeddingTestResult.latencyMs,
                  fallback: state.embeddingTestResult.fallbackActive
                    ? tr('settings.embTestFallback')
                    : '',
                })
              : tr('settings.embTestFail', {
                  error: state.embeddingTestResult.error || 'Unknown error',
                })
          )}</span></div>`
        : ''
    }</section><section class="ml-card"><h3 class="ml-card-title">${ht('settings.triageLlmTitle')}</h3><p class="ml-card-desc">${ht('settings.triageLlmDesc')}</p><form class="ml-form" id="ml-triage-llm-form"><div class="ml-form-row"><div class="ml-field"><label class="ml-label" for="ml-triage-provider">${ht('settings.triageLlmProvider')}</label><select class="ml-input" id="ml-triage-provider" name="provider"><option value="auto" ${state.triageLlm.provider === 'auto' ? 'selected' : ''}>${ht('settings.triageLlmAuto')}</option><option value="ollama" ${state.triageLlm.provider === 'ollama' ? 'selected' : ''}>${ht('settings.triageLlmOllama')}</option><option value="gemini" ${state.triageLlm.provider === 'gemini' ? 'selected' : ''}>${ht('settings.triageLlmGemini')}</option><option value="openai-compatible" ${state.triageLlm.provider === 'openai-compatible' ? 'selected' : ''}>${ht('settings.triageLlmOpenai')}</option><option value="none" ${state.triageLlm.provider === 'none' ? 'selected' : ''}>${ht('settings.triageLlmNone')}</option></select></div>${
      state.triageLlm.provider === 'ollama' ||
      state.triageLlm.provider === 'gemini' ||
      state.triageLlm.provider === 'openai-compatible'
        ? `<div class="ml-field"><label class="ml-label" for="ml-triage-model">${ht('settings.modelLabel')}</label><input class="ml-input" id="ml-triage-model" name="model" value="${escapeAttr(state.triageLlm.model ?? '')}" placeholder="${
            state.triageLlm.provider === 'ollama'
              ? 'qwen2.5:7b'
              : state.triageLlm.provider === 'gemini'
                ? 'gemini-4-hydrogen'
                : 'gpt-4o-mini'
          }" /></div><div class="ml-field"><label class="ml-label" for="ml-triage-endpoint">${ht('settings.endpointLabel')}</label><input class="ml-input" id="ml-triage-endpoint" name="endpoint" value="${escapeAttr(state.triageLlm.endpoint ?? '')}" placeholder="${
            state.triageLlm.provider === 'ollama'
              ? 'http://127.0.0.1:11434'
              : state.triageLlm.provider === 'gemini'
                ? 'https://generativelanguage.googleapis.com/v1beta/openai'
                : 'https://api.openai.com/v1'
          }" /></div>`
        : ''
    }${
      state.triageLlm.provider === 'gemini' || state.triageLlm.provider === 'openai-compatible'
        ? `<div class="ml-field"><label class="ml-label" for="ml-triage-env">${ht('settings.envLabel')}</label><input class="ml-input" id="ml-triage-env" name="apiKeyEnv" value="${escapeAttr(
            state.triageLlm.apiKeyEnv ||
              (state.triageLlm.provider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY')
          )}" placeholder="${state.triageLlm.provider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY'}" /></div>`
        : ''
    }</div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-primary ml-btn-sm" ${state.triageLlmBusy ? 'disabled' : ''}>${ht('settings.triageLlmSave')}</button></div></form></section>`;
  } else {
    const pinnedFallback = state.allMemories.filter((m) => m.pinned).length;
    const diagHealthHtml = renderHealthAndCircuitStripHtml({
      health: state.health ?? state.stats?.health,
      circuit: state.dreamCircuit ?? state.stats?.dreamCircuit,
      zeroTokenMode: state.zeroTokenMode,
      maxIndexLines: state.autoDreamConfig.maxIndexLines ?? 200,
      maxIndexBytes: state.autoDreamConfig.maxIndexBytes ?? 4608,
      pinnedCountFallback: pinnedFallback > 0 ? pinnedFallback : undefined,
      lang: state.lang,
      resetBusy: state.circuitResetBusy,
    });
    tabBody = `${diagHealthHtml ? `<section class="ml-card" style="padding:0;overflow:hidden;">${diagHealthHtml}</section>` : ''}<section class="ml-card"><div class="ml-card-inline"><div class="ml-card-inline-head"><h3 class="ml-card-title">${ht('settings.diagToggle')}</h3><p class="ml-card-desc">${ht('settings.diagDesc')}</p></div><div class="ml-action-bar">${btn(`data-run-reindex="1"${state.reindexBusy ? ' disabled' : ''}`, escapeHtml(state.reindexBusy ? tr('settings.reindexing') : tr('settings.reindexVault')))}${btn(`data-run-doctor="1"${state.doctorBusy ? ' disabled' : ''}`, escapeHtml(state.doctorBusy ? tr('settings.checking') : tr('settings.doctor')), 'ml-btn-primary ml-btn-sm')}</div></div>${
      state.reindexResult
        ? `<div class="ml-banner ml-banner-info" style="margin-top:10px;margin-bottom:0;"><span>${ht('settings.reindexSummary', { indexed: state.reindexResult.indexed, ms: state.reindexResult.durationMs, errors: state.reindexResult.errors.length })}</span></div>`
        : ''
    }${
      state.doctorReport
        ? `<div style="margin-top:12px;display:flex;flex-direction:column;gap:5px;"><div style="font-size:11.5px;color:var(--t3);">${ht('settings.doctorMeta', { dir: state.doctorReport.vaultDir, node: state.doctorReport.nodeVersion })}</div>${state.doctorReport.checks
            .map(
              (c) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;padding:6px 10px;border-radius:5px;background:var(--bg2);"><span><strong>${escapeHtml(c.name)}</strong>: ${escapeHtml(c.detail)}</span><span class="ml-badge ${c.ok ? 'is-success' : 'is-danger'}">${escapeHtml(c.ok ? tr('settings.doctorOk') : tr('settings.doctorIssue'))}</span></div>`
            )
            .join('')}</div>`
        : ''
    }</section><section class="ml-card"><h3 class="ml-card-title">${ht('settings.prefetchTitle')}</h3><form class="ml-form" id="ml-prefetch-form" style="margin-top:8px;"><div class="ml-form-row"><input class="ml-input" name="query" placeholder="${at('settings.prefetchQueryPlaceholder')}" required /><input class="ml-input" name="sessionId" value="preview-session" placeholder="${at('settings.prefetchSessionPlaceholder')}" required /><input class="ml-input" name="scope" placeholder="${at('settings.prefetchScopePlaceholder')}" /></div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-sm" ${state.prefetchBusy ? 'disabled' : ''}>${ht('settings.prefetchRun')}</button></div></form>${
      state.prefetchResult
        ? `<div class="ml-kv-grid" style="margin-top:10px;"><div><div class="ml-kv-label">${ht('settings.prefetchInjected')}</div><div class="ml-kv-val">${ht('settings.prefetchInjectedVal', { count: state.prefetchResult.injected.length, tokens: state.prefetchResult.estimatedTokens })}</div></div><div><div class="ml-kv-label">${ht('settings.prefetchSkipped')}</div><div class="ml-kv-val">${ht('settings.prefetchSkippedVal', { dedup: state.prefetchResult.skippedAlreadyInjected, untrusted: state.prefetchResult.skippedUntrusted })}</div></div><div><div class="ml-kv-label">${ht('settings.prefetchLatency')}</div><div class="ml-kv-val">${state.prefetchResult.latencyMs} ms</div></div></div>${state.prefetchResult.formattedContext ? `<pre class="ml-raw-pre" style="margin-top:8px;">${escapeHtml(state.prefetchResult.formattedContext)}</pre>` : ''}`
        : ''
    }</section>${renderObservationalPanelHtml()}`;
  }

  return `<div class="ml-segmented" role="tablist" style="margin-bottom:14px;">${tabs
    .map(
      (tab) => `<button type="button" role="tab" aria-selected="${state.settingsTab === tab.id ? 'true' : 'false'}" class="ml-seg-tab ${state.settingsTab === tab.id ? 'is-active' : ''}" data-settings-tab="${tab.id}"><span>${ht(tab.labelKey)}</span>${tab.warn ? `<span class="ml-dot-alert"></span>` : ''}</button>`
    )
    .join('')}</div>${tabBody}`;
}

export function renderSettingsView(): string {
  return `<div class="ml-subbar"><div class="ml-subbar-group"><strong style="font-size:13px;">${ht('settings.modalTitle')}</strong></div></div><div class="ml-scroll-view"><div class="ml-centered-col">${renderSettingsPanelHtml()}</div></div>`;
}
