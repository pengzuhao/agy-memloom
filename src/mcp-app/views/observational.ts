/**
 * Observational Memory Compression Panel (`src/mcp-app/views/observational.ts`).
 */

import { escapeAttr, escapeHtml } from '../markdown.js';
import { at, btn, ht, tr } from '../modules/dom.js';
import { state } from '../modules/state.js';

export function renderObservationalPanelHtml(): string {
  return `<section class="ml-card"><h3 class="ml-card-title">${ht('om.title')}</h3><p class="ml-card-desc">${ht('om.desc')}</p><form class="ml-form" id="ml-observe-form"><div class="ml-form-row"><input class="ml-input" id="ml-om-session" name="sessionId" value="${escapeAttr(state.omSessionId)}" placeholder="${at('om.sessionPlaceholder')}" required /></div><textarea class="ml-textarea" id="ml-om-input" name="jsonlText" rows="5" placeholder="${at('om.inputPlaceholder')}" required>${escapeHtml(state.omInputText)}</textarea><div class="ml-action-bar">${btn(`data-om-fill-sample="1"${state.omBusy ? ' disabled' : ''}`, ht('om.fillSample'))}<button type="submit" class="ml-btn ml-btn-primary ml-btn-sm" ${state.omBusy ? 'disabled' : ''}>${escapeHtml(state.omBusy ? tr('om.running') : tr('om.runBtn'))}</button></div></form>${
    state.omResult
      ? `<div style="margin-top:10px;"><div class="ml-kv-grid">${
          typeof state.omResult.rawTokens === 'number' && typeof state.omResult.compressedTokens === 'number'
            ? `<div><div class="ml-kv-label">${ht('om.prefixTitle')}</div><div class="ml-kv-val">${ht('om.statsTokens', {
                raw: state.omResult.rawTokens,
                compressed: state.omResult.compressedTokens,
                pct: state.omResult.savedPct ?? 0,
              })}</div></div>`
            : ''
        }<div><div class="ml-kv-label">${escapeHtml(state.omResult.sessionId)}</div><div class="ml-kv-val">${ht('om.statsMeta', {
          count: state.omResult.observationCount,
          reflected: tr(state.omResult.reflectionPresent ? 'om.reflectedYes' : 'om.reflectedNo'),
        })}</div></div></div><pre class="ml-om-prefix">${escapeHtml(state.omResult.stablePrefix)}</pre></div>`
      : ''
  }${
    state.observationalSessions.length > 0
      ? `<div style="margin-top:10px;"><div style="font-size:11.5px;color:var(--t3);">${ht('om.savedSessionsTitle')}</div><div class="ml-om-sessions">${state.observationalSessions
          .slice(0, 12)
          .map(
            (s) => `<button type="button" class="ml-filter-pill ${state.omResult?.sessionId === s.sessionId ? 'is-active' : ''}" data-om-load-session="${escapeAttr(s.sessionId)}"><span>${escapeHtml(s.sessionId)}</span><span class="ml-badge">${s.observationCount}</span></button>`
          )
          .join('')}</div></div>`
      : ''
  }</section>`;
}
