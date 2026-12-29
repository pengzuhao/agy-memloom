/**
 * Plan B Engineering Audit Scoreboard Console (`src/mcp-app/views/scoreboard.ts`).
 *
 * Pure, unit-testable renderer for the vault health scoreboard, 7-run SVG trend sparkline,
 * 4-dimension weighted progress breakdown, offline golden-set evaluation strip, and
 * scope-filterable engineering audit table (desktop table + narrow mobile stacked cards).
 *
 * Strict CSP: zero inline event handlers (`on*`), all interactions via `data-*` attributes.
 */

import type { UiLanguage } from '../../types.js';
import { t, type I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml, formatRelativeTime } from '../markdown.js';
import { localizeCircuitReason } from '../modules/helpers.js';
import type {
  ScoreboardActionKind,
  ScoreboardDeductionItem,
  ScoreboardDimensionKey,
  ScoreboardDimensionScore,
  ScoreboardMemoryRow,
  ScoreboardTrendPoint,
  VaultScoreboard,
} from '../types.js';

export type ScoreboardTab = 'deductions' | 'waste' | 'top';

const DIMENSION_ORDER: readonly ScoreboardDimensionKey[] = [
  'cleanliness',
  'trust',
  'activity',
  'efficiency',
];

const DIMENSION_MAX_FALLBACK: Record<ScoreboardDimensionKey, number> = {
  cleanliness: 30,
  trust: 25,
  activity: 25,
  efficiency: 20,
};

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function formatNum(val: number | undefined, decimals = 0): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  if (decimals <= 0) return String(Math.round(val));
  return val.toFixed(decimals);
}

/** Deterministic busy key shared between the view renderer and delegated action handlers. */
export function buildScoreboardActionBusyKey(
  actionKind: string,
  memoryId?: string,
  memoryIds?: string[]
): string {
  const idPart = memoryId?.trim() || (memoryIds && memoryIds.length > 0 ? memoryIds.join(',') : '');
  return `${actionKind}:${idPart}`;
}

function getActionLabel(actionKind: ScoreboardActionKind, lang: UiLanguage): string {
  const key = `sb.action.${actionKind}` as I18nKey;
  return t(lang, key);
}

function getDimLabel(key: ScoreboardDimensionKey, lang: UiLanguage): string {
  return t(lang, `sb.dim.${key}` as I18nKey);
}

function getToneClass(ratio: number): string {
  if (ratio >= 0.8) return 'is-ok';
  if (ratio >= 0.55) return 'is-warn';
  return 'is-danger';
}

function getDeltaMeta(delta: number): { cls: string; text: string } {
  const rounded = Math.round(delta);
  if (rounded > 0) return { cls: 'is-pos', text: `+${rounded}` };
  if (rounded < 0) return { cls: 'is-neg', text: `${rounded}` };
  return { cls: 'is-flat', text: '0' };
}

function getTrendPointLabel(label: string, lang: UiLanguage): string {
  if (!label) return '';
  if (label === 'Now') return t(lang, 'sb.trendNow');
  return label;
}

function getLocalizedDimensionHint(d: ScoreboardDimensionScore, lang: UiLanguage): string {
  const raw = d.hint || '—';
  if (lang === 'en' || raw === '—') return raw;
  const circuitText = (c: string) =>
    c === 'broken'
      ? t(lang, 'sb.circuit.broken')
      : c === 'backoff'
        ? t(lang, 'sb.circuit.backoff')
        : t(lang, 'sb.circuit.healthy');
  if (d.key === 'cleanliness') {
    const m = raw.match(/(\d+)\s+hygiene,\s*(\d+)\s+pseudo-scope,\s*(\d+)\s+sparse kw/i);
    if (m) {
      return t(lang, 'sb.dimHint.cleanliness', { hygiene: m[1]!, pseudo: m[2]!, sparse: m[3]! });
    }
  } else if (d.key === 'trust') {
    const mEmpty = raw.match(/0 auto edits yet;\s*circuit\s+(healthy|backoff|broken)/i);
    if (mEmpty) {
      return t(lang, 'sb.dimHint.trustEmpty', { circuit: circuitText(mEmpty[1]!.toLowerCase()) });
    }
    const m = raw.match(/(\d+\/\d+)\s+kept;\s*circuit\s+(healthy|backoff|broken)/i);
    if (m) {
      return t(lang, 'sb.dimHint.trust', { kept: m[1]!, circuit: circuitText(m[2]!.toLowerCase()) });
    }
  } else if (d.key === 'activity') {
    const m = raw.match(/MEMORY\.md\s+(\d+)%,\s*(\d+)\s+conflict,\s*(\d+)\s+stale 90d/i);
    if (m) {
      return t(lang, 'sb.dimHint.activity', { pct: m[1]!, conflict: m[2]!, stale: m[3]! });
    }
  } else if (d.key === 'efficiency') {
    const m = raw.match(/0-tok share\s+(\d+)%,\s*(\d+)\s+high-waste/i);
    if (m) {
      return t(lang, 'sb.dimHint.efficiency', { share: m[1]!, waste: m[2]! });
    }
  }
  return raw;
}

function getLocalizedDeductionTitle(d: ScoreboardDeductionItem, lang: UiLanguage): string {
  if (lang === 'en') return d.title;
  switch (d.id) {
    case 'cleanliness-hygiene':
      return t(lang, 'sb.ded.hygiene.title');
    case 'cleanliness-pseudo-scope':
      return t(lang, 'sb.ded.pseudoScope.title');
    case 'cleanliness-keywords':
      return t(lang, 'sb.ded.keywords.title');
    case 'trust-auto-undo':
      return t(lang, 'sb.ded.autoUndo.title');
    case 'trust-circuit':
      return /backoff/i.test(d.title)
        ? t(lang, 'sb.ded.circuitBackoff.title')
        : t(lang, 'sb.ded.circuitBroken.title');
    case 'activity-memory-md-cap':
      return t(lang, 'sb.ded.memoryMdCap.title');
    case 'activity-hard-conflicts':
      return t(lang, 'sb.ded.hardConflicts.title');
    case 'activity-stale-90d':
      return t(lang, 'sb.ded.stale90d.title');
    case 'efficiency-dream-budget':
      return t(lang, 'sb.ded.dreamBudget.title');
    case 'efficiency-prefetch-waste':
      return t(lang, 'sb.ded.prefetchWaste.title');
    default:
      return d.title;
  }
}

function getLocalizedDeductionSymptom(d: ScoreboardDeductionItem, lang: UiLanguage): string {
  const raw = d.symptom;
  if (lang === 'en') return raw;
  switch (d.id) {
    case 'cleanliness-hygiene': {
      const m = raw.match(/^(\d+)\s+active item/i);
      return m ? `${m[1]} 条活跃记忆包含失效 file:// 链接、<truncated> 截断标记或脏 "- " 标题前缀` : raw;
    }
    case 'cleanliness-pseudo-scope': {
      const m = raw.match(/^(\d+)\s+active item/i);
      return m ? `${m[1]} 条活跃记忆仍使用旧版伪 Scope（project:app/daemon/scripts）` : raw;
    }
    case 'cleanliness-keywords': {
      const m = raw.match(/^(\d+\/\d+)\s+active item/i);
      return m ? `${m[1]} 条活跃记忆的双语触发词少于 4 个` : raw;
    }
    case 'trust-auto-undo': {
      const m = raw.match(/^(\d+\/\d+)\s+automated/i);
      return m ? `${m[1]} 项自动 Gemini/LLM 改动需要手动撤销` : raw;
    }
    case 'trust-circuit':
      return localizeCircuitReason(raw, lang);
    case 'activity-memory-md-cap': {
      const m = raw.match(/at\s+(\d+)%\s+of cap\s*\((\d+\/\d+)\s+lines,\s*(\d+\/\d+)\s+bytes\)/i);
      return m ? `MEMORY.md 已占上限 ${m[1]}%（${m[2]} 行，${m[3]} 字节）` : raw;
    }
    case 'activity-hard-conflicts': {
      const m = raw.match(/^(\d+)\s+active memory/i);
      return m ? `${m[1]} 条活跃记忆被标记为硬冲突（reviewKind="conflict"）` : raw;
    }
    case 'activity-stale-90d': {
      const m = raw.match(/^(\d+\/\d+)\s+non-exempt/i);
      return m ? `${m[1]} 条非豁免的 decision/lesson/fact 记忆近 90 天零命中` : raw;
    }
    case 'efficiency-dream-budget': {
      const mOver = raw.match(/^(\d+)\s+Stage 2 run\(s\) exceeded\s+(\d+)\s+tokens;\s*Stage 1 0-token share is\s+(\d+)%/i);
      if (mOver) {
        return `${mOver[1]} 次二阶段整理超出 ${mOver[2]} token 预算；一阶段 0-Token 占比 ${mOver[3]}%`;
      }
      const mShare = raw.match(/0-token share is\s+(\d+)%/i);
      if (mShare) {
        return `一阶段 0-Token 占比 ${mShare[1]}%（目标 ≥ 50%）`;
      }
      return raw;
    }
    case 'efficiency-prefetch-waste': {
      const m = raw.match(/^(\d+)\s+active memory/i);
      return m ? `${m[1]} 条活跃记忆被注入 ≥ 5 次但采纳为 0` : raw;
    }
    default:
      return raw;
  }
}

/** Render the 7-run SVG trend sparkline using CSS vars and >= 12px SVG labels. */
export function renderScoreboardSparklineSvg(
  trend: ScoreboardTrendPoint[],
  lang: UiLanguage
): string {
  const W = 320;
  const H = 96;
  const padL = 28;
  const padR = 16;
  const padT = 18;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const pts = (trend ?? []).slice(-7);

  if (pts.length === 0) {
    return `<svg class="ml-sb-sparkline-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeAttr(
      t(lang, 'sb.trendTitle')
    )}"><line x1="${padL}" y1="${padT + plotH / 2}" x2="${W - padR}" y2="${padT + plotH / 2}" stroke="var(--b1)" stroke-width="1" stroke-dasharray="3 3" /><text x="${W / 2}" y="${padT + plotH / 2 + 4}" text-anchor="middle" fill="var(--t3)" font-size="12">${escapeHtml(
      t(lang, 'sb.trendEmpty')
    )}</text></svg>`;
  }

  const scores = pts.map((p) => clamp(p.score, 0, 100));
  const rawMin = Math.min(...scores);
  const rawMax = Math.max(...scores);
  const yMin = Math.max(0, Math.floor((rawMin - 6) / 5) * 5);
  const yMax = Math.min(100, Math.ceil((rawMax + 6) / 5) * 5);
  const ySpan = Math.max(10, yMax - yMin);

  const toY = (s: number): number => {
    const norm = (clamp(s, yMin, yMax) - yMin) / ySpan;
    return Number((padT + plotH - norm * plotH).toFixed(1));
  };

  if (pts.length === 1) {
    const only = pts[0]!;
    const cx = Number((padL + plotW / 2).toFixed(1));
    const cy = toY(only.score);
    const label = only.label || formatRelativeTime(only.ranAt, lang);
    return `<svg class="ml-sb-sparkline-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeAttr(
      t(lang, 'sb.trendTitle')
    )}"><line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="var(--b1)" stroke-width="1" /><line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="var(--b1)" stroke-width="1" /><line x1="${padL}" y1="${cy}" x2="${W - padR}" y2="${cy}" stroke="var(--b2)" stroke-width="1" stroke-dasharray="3 3" /><circle cx="${cx}" cy="${cy}" r="4.5" fill="var(--accent)" stroke="var(--bg1)" stroke-width="2" /><text x="${cx}" y="${Math.max(12, cy - 9)}" text-anchor="middle" fill="var(--t1)" font-size="12" font-weight="600">${Math.round(
      clamp(only.score, 0, 100)
    )}</text><text x="${cx}" y="${H - 6}" text-anchor="middle" fill="var(--t3)" font-size="12">${escapeHtml(
      t(lang, 'sb.trendSingle', { label })
    )}</text></svg>`;
  }

  const coords = pts.map((p, idx) => {
    const x = Number((padL + (idx / (pts.length - 1)) * plotW).toFixed(1));
    const y = toY(p.score);
    return {
      x,
      y,
      score: Math.round(clamp(p.score, 0, 100)),
      label: getTrendPointLabel(p.label || '', lang),
    };
  });

  const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const areaPoints = `${first.x},${padT + plotH} ${polylinePoints} ${last.x},${padT + plotH}`;

  const gridTop = padT;
  const gridMid = Number((padT + plotH / 2).toFixed(1));
  const gridBot = padT + plotH;

  const dotsHtml = coords
    .map((c, idx) => {
      const isLast = idx === coords.length - 1;
      return `<circle cx="${c.x}" cy="${c.y}" r="${isLast ? 4 : 2.8}" fill="${
        isLast ? 'var(--accent)' : 'var(--bg1)'
      }" stroke="var(--accent)" stroke-width="${isLast ? 2 : 1.5}"><title>${escapeHtml(
        `${c.label}: ${c.score}`
      )}</title></circle>`;
    })
    .join('');

  const lastLabelY = last.y <= padT + 14 ? Math.min(gridBot - 2, last.y + 16) : Math.max(12, last.y - 8);
  const firstXLabel = first.label;
  const lastXLabel = last.label;

  return `<svg class="ml-sb-sparkline-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeAttr(
    t(lang, 'sb.trendTitle')
  )}"><line x1="${padL}" y1="${gridTop}" x2="${W - padR}" y2="${gridTop}" stroke="var(--b1)" stroke-width="1" /><line x1="${padL}" y1="${gridMid}" x2="${W - padR}" y2="${gridMid}" stroke="var(--b1)" stroke-width="1" stroke-dasharray="2 3" /><line x1="${padL}" y1="${gridBot}" x2="${W - padR}" y2="${gridBot}" stroke="var(--b1)" stroke-width="1" /><text x="${padL - 4}" y="${gridTop + 4}" text-anchor="end" fill="var(--t3)" font-size="12">${yMax}</text><text x="${padL - 4}" y="${gridBot + 4}" text-anchor="end" fill="var(--t3)" font-size="12">${yMin}</text><polygon points="${areaPoints}" fill="var(--accent)" fill-opacity="0.10" /><polyline points="${polylinePoints}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />${dotsHtml}<text x="${last.x}" y="${lastLabelY}" text-anchor="end" fill="var(--t1)" font-size="12" font-weight="600">${last.score}</text><text x="${padL}" y="${H - 6}" text-anchor="start" fill="var(--t3)" font-size="12">${escapeHtml(
    firstXLabel
  )}</text><text x="${W - padR}" y="${H - 6}" text-anchor="end" fill="var(--t3)" font-size="12">${escapeHtml(
    lastXLabel
  )}</text></svg>`;
}

function renderDimensionsHtml(dimensions: ScoreboardDimensionScore[], lang: UiLanguage): string {
  const byKey = new Map<ScoreboardDimensionKey, ScoreboardDimensionScore>();
  for (const d of dimensions ?? []) {
    byKey.set(d.key, d);
  }
  const ordered: ScoreboardDimensionScore[] = DIMENSION_ORDER.map((key) => {
    const existing = byKey.get(key);
    if (existing) return existing;
    return {
      key,
      score: 0,
      maxScore: DIMENSION_MAX_FALLBACK[key],
      hint: '—',
    };
  });

  return ordered
    .map((d) => {
      const maxScore = d.maxScore > 0 ? d.maxScore : DIMENSION_MAX_FALLBACK[d.key];
      const clampedScore = clamp(d.score, 0, maxScore);
      const ratio = maxScore > 0 ? clampedScore / maxScore : 0;
      const pct = clamp(Math.round(ratio * 100), 0, 100);
      const tone = getToneClass(ratio);
      return `<div class="ml-sb-dim-row" data-sb-dim="${escapeAttr(d.key)}"><div class="ml-sb-dim-head"><span class="ml-sb-dim-name">${escapeHtml(
        getDimLabel(d.key, lang)
      )}</span><span class="ml-sb-dim-score">${formatNum(clampedScore)} / ${formatNum(
        maxScore
      )}</span></div><div class="ml-sb-bar-track" role="progressbar" aria-valuenow="${Math.round(
        clampedScore
      )}" aria-valuemin="0" aria-valuemax="${Math.round(
        maxScore
      )}" aria-label="${escapeAttr(
        getDimLabel(d.key, lang)
      )}"><div class="ml-sb-bar-fill ${tone}" style="width:${pct}%;"></div></div><div class="ml-sb-dim-hint">${escapeHtml(
        getLocalizedDimensionHint(d, lang)
      )}</div></div>`;
    })
    .join('');
}

function renderGoldenEvalStripHtml(scoreboard: VaultScoreboard, evalBusy: boolean, lang: UiLanguage): string {
  const ev = scoreboard.goldenEval;
  const runBtnLabel = evalBusy ? t(lang, 'sb.evalRunningBtn') : t(lang, 'sb.evalRunBtn');
  const runBtn = `<button type="button" class="ml-btn ml-btn-sm ml-sb-eval-btn" data-sb-eval="1"${
    evalBusy ? ' disabled' : ''
  }>${escapeHtml(runBtnLabel)}</button>`;

  if (!ev?.available) {
    return `<div class="ml-sb-eval-strip is-empty"><div class="ml-sb-eval-left"><span class="ml-sb-eval-title">${escapeHtml(
      t(lang, 'sb.evalTitle')
    )}</span><span class="ml-sb-eval-empty-msg">${escapeHtml(
      t(lang, 'sb.evalEmpty')
    )}</span></div>${runBtn}</div>`;
  }

  const ts = ev.ranAt ? formatRelativeTime(ev.ranAt, lang) : '';
  const cases =
    typeof ev.totalCases === 'number' && Number.isFinite(ev.totalCases)
      ? t(lang, 'sb.evalCases', { count: ev.totalCases })
      : '';
  const metaParts = [cases, ts].filter(Boolean).join(' · ');

  return `<div class="ml-sb-eval-strip"><div class="ml-sb-eval-left"><div class="ml-sb-eval-head"><span class="ml-sb-eval-title">${escapeHtml(
    t(lang, 'sb.evalTitle')
  )}</span>${
    metaParts ? `<span class="ml-sb-eval-meta">${escapeHtml(metaParts)}</span>` : ''
  }</div><div class="ml-sb-eval-metrics"><div class="ml-sb-eval-kpi"><span class="ml-sb-eval-kpi-k">${escapeHtml(
    t(lang, 'sb.evalRecall')
  )}</span><span class="ml-sb-eval-kpi-v">${formatNum(ev.recallAt3, 1)}%</span></div><div class="ml-sb-eval-kpi"><span class="ml-sb-eval-kpi-k">${escapeHtml(
    t(lang, 'sb.evalMrr')
  )}</span><span class="ml-sb-eval-kpi-v">${formatNum(ev.mrr, 2)}</span></div><div class="ml-sb-eval-kpi"><span class="ml-sb-eval-kpi-k">${escapeHtml(
    t(lang, 'sb.evalAnchor')
  )}</span><span class="ml-sb-eval-kpi-v">${formatNum(ev.anchorHit, 1)}%</span></div><div class="ml-sb-eval-kpi"><span class="ml-sb-eval-kpi-k">${escapeHtml(
    t(lang, 'sb.evalZeroLeak')
  )}</span><span class="ml-sb-eval-kpi-v">${formatNum(ev.crossScopeZeroLeak, 1)}%</span></div></div></div>${runBtn}</div>`;
}

function renderDeductionActionButton(
  d: ScoreboardDeductionItem,
  actionBusyKey: string | null,
  lang: UiLanguage
): string {
  const ids = (d.memoryIds ?? []).filter(Boolean);
  const singleId = ids.length === 1 ? ids[0] : undefined;
  const csv = ids.length > 0 ? ids.join(',') : undefined;
  const busyKey = buildScoreboardActionBusyKey(d.actionKind, singleId, ids);
  const isBusy = Boolean(actionBusyKey && actionBusyKey === busyKey);
  const idAttr = singleId ? ` data-sb-memory-id="${escapeAttr(singleId)}"` : '';
  const idsAttr = csv ? ` data-sb-memory-ids="${escapeAttr(csv)}"` : '';
  return `<button type="button" class="ml-btn ml-btn-sm ml-sb-act-btn" data-sb-action="${escapeAttr(
    d.actionKind
  )}"${idAttr}${idsAttr}${isBusy ? ' disabled' : ''}>${escapeHtml(
    isBusy ? t(lang, 'sb.actionBusy') : getActionLabel(d.actionKind, lang)
  )}</button>`;
}

function renderMemoryLinkHtml(id: string, title: string): string {
  return `<button type="button" class="ml-sb-mem-link" data-wiki-select-memory="${escapeAttr(
    id
  )}">${escapeHtml(title)}</button>`;
}

function renderDeductionRowsHtml(
  items: ScoreboardDeductionItem[],
  actionBusyKey: string | null,
  lang: UiLanguage
): string {
  if (items.length === 0) {
    return `<div class="ml-sb-empty">${escapeHtml(t(lang, 'sb.emptyDeductions'))}</div>`;
  }

  const desktopRows = items
    .map((d) => {
      const ids = (d.memoryIds ?? []).filter(Boolean);
      const refHtml =
        ids.length > 0
          ? `<div class="ml-sb-sub-refs">${renderMemoryLinkHtml(
              ids[0]!,
              ids.length > 1 ? t(lang, 'sb.relatedIds', { count: ids.length }) : `#${ids[0]}`
            )}</div>`
          : '';
      return `<tr><td><div class="ml-sb-issue-title"><span class="ml-sb-dim-pill">${escapeHtml(
        getDimLabel(d.category, lang)
      )}</span><span>${escapeHtml(getLocalizedDeductionTitle(d, lang))}</span></div><div class="ml-sb-issue-symptom">${escapeHtml(
        getLocalizedDeductionSymptom(d, lang)
      )}</div>${refHtml}</td><td><span class="ml-sb-scope-pill">${escapeHtml(
        d.scope || 'global'
      )}</span></td><td class="ml-sb-num"><span class="ml-sb-gain-pill">+${Math.round(
        Math.max(0, d.gain)
      )}</span></td><td class="ml-sb-act-col">${renderDeductionActionButton(
        d,
        actionBusyKey,
        lang
      )}</td></tr>`;
    })
    .join('');

  const mobileCards = items
    .map((d) => {
      const ids = (d.memoryIds ?? []).filter(Boolean);
      const refHtml =
        ids.length > 0
          ? renderMemoryLinkHtml(
              ids[0]!,
              ids.length > 1 ? t(lang, 'sb.relatedIds', { count: ids.length }) : `#${ids[0]}`
            )
          : '';
      return `<article class="ml-sb-mcard"><div class="ml-sb-mcard-head"><span class="ml-sb-dim-pill">${escapeHtml(
        getDimLabel(d.category, lang)
      )}</span><span class="ml-sb-scope-pill">${escapeHtml(
        d.scope || 'global'
      )}</span><span class="ml-sb-gain-pill">+${Math.round(
        Math.max(0, d.gain)
      )}</span></div><div class="ml-sb-mcard-title">${escapeHtml(
        getLocalizedDeductionTitle(d, lang)
      )}</div><div class="ml-sb-issue-symptom">${escapeHtml(
        getLocalizedDeductionSymptom(d, lang)
      )}</div><div class="ml-sb-mcard-foot"><div class="ml-sb-mcard-refs">${refHtml}</div>${renderDeductionActionButton(
        d,
        actionBusyKey,
        lang
      )}</div></article>`;
    })
    .join('');

  return `<div class="ml-sb-table-desktop"><table class="ml-sb-table"><thead><tr><th>${escapeHtml(
    t(lang, 'sb.col.issue')
  )}</th><th style="width:130px;">${escapeHtml(
    t(lang, 'sb.col.scope')
  )}</th><th style="width:88px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.gain')
  )}</th><th style="width:128px;" class="ml-sb-act-col">${escapeHtml(
    t(lang, 'sb.col.action')
  )}</th></tr></thead><tbody>${desktopRows}</tbody></table></div><div class="ml-sb-table-mobile">${mobileCards}</div>`;
}

function renderMemoryStateBadges(row: ScoreboardMemoryRow, lang: UiLanguage): string {
  const badges: string[] = [];
  if (row.pinned) {
    badges.push(`<span class="ml-sb-state-pill is-pinned">${escapeHtml(t(lang, 'sb.statePinned'))}</span>`);
  }
  if (row.needsReview) {
    badges.push(`<span class="ml-sb-state-pill is-review">${escapeHtml(t(lang, 'sb.stateReview'))}</span>`);
  }
  if (badges.length === 0) {
    badges.push(`<span class="ml-sb-state-pill">${escapeHtml(t(lang, 'sb.stateNormal'))}</span>`);
  }
  return badges.join('');
}

function renderWasteRowsHtml(
  items: ScoreboardMemoryRow[],
  actionBusyKey: string | null,
  lang: UiLanguage
): string {
  if (items.length === 0) {
    return `<div class="ml-sb-empty">${escapeHtml(t(lang, 'sb.emptyWaste'))}</div>`;
  }

  const mkActions = (row: ScoreboardMemoryRow): string => {
    const boundKey = buildScoreboardActionBusyKey('bound_single', row.id);
    const arcKey = buildScoreboardActionBusyKey('archive', row.id);
    const boundBusy = Boolean(actionBusyKey && actionBusyKey === boundKey);
    const arcBusy = Boolean(actionBusyKey && actionBusyKey === arcKey);
    return `<div class="ml-sb-act-group"><button type="button" class="ml-btn ml-btn-sm ml-sb-act-btn" data-sb-action="bound_single" data-sb-memory-id="${escapeAttr(
      row.id
    )}"${boundBusy ? ' disabled' : ''}>${escapeHtml(
      t(lang, boundBusy ? 'sb.actionBusy' : 'sb.action.bound_single')
    )}</button><button type="button" class="ml-btn ml-btn-sm ml-btn-ghost ml-sb-act-btn" data-sb-action="archive" data-sb-memory-id="${escapeAttr(
      row.id
    )}"${arcBusy ? ' disabled' : ''}>${escapeHtml(
      t(lang, arcBusy ? 'sb.actionBusy' : 'sb.action.archive')
    )}</button></div>`;
  };

  const desktopRows = items
    .map(
      (row) =>
        `<tr><td>${renderMemoryLinkHtml(row.id, row.title)}<div class="ml-sb-sub-id">#${escapeHtml(
          row.id
        )}</div></td><td><span class="ml-sb-scope-pill">${escapeHtml(
          row.scope || 'global'
        )}</span></td><td class="ml-sb-num">${Math.max(
          0,
          Math.round(row.injected)
        )}</td><td class="ml-sb-num">${Math.max(
          0,
          Math.round(row.expanded)
        )}</td><td class="ml-sb-num">${formatNum(
          clamp(row.adoptionRate, 0, 100),
          0
        )}%</td><td>${renderMemoryStateBadges(
          row,
          lang
        )}</td><td class="ml-sb-act-col">${mkActions(row)}</td></tr>`
    )
    .join('');

  const mobileCards = items
    .map(
      (row) =>
        `<article class="ml-sb-mcard"><div class="ml-sb-mcard-head"><span class="ml-sb-scope-pill">${escapeHtml(
          row.scope || 'global'
        )}</span>${renderMemoryStateBadges(row, lang)}</div><div class="ml-sb-mcard-title">${renderMemoryLinkHtml(
          row.id,
          row.title
        )}</div><div class="ml-sb-mcard-stats"><span>${escapeHtml(
          t(lang, 'sb.col.injected')
        )}: <strong>${Math.max(0, Math.round(row.injected))}</strong></span><span>${escapeHtml(
          t(lang, 'sb.col.expanded')
        )}: <strong>${Math.max(0, Math.round(row.expanded))}</strong></span><span>${escapeHtml(
          t(lang, 'sb.col.adoption')
        )}: <strong>${formatNum(clamp(row.adoptionRate, 0, 100), 0)}%</strong></span></div><div class="ml-sb-mcard-foot"><span></span>${mkActions(
          row
        )}</div></article>`
    )
    .join('');

  return `<div class="ml-sb-table-desktop"><table class="ml-sb-table"><thead><tr><th>${escapeHtml(
    t(lang, 'sb.col.memory')
  )}</th><th style="width:120px;">${escapeHtml(
    t(lang, 'sb.col.scope')
  )}</th><th style="width:70px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.injected')
  )}</th><th style="width:70px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.expanded')
  )}</th><th style="width:76px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.adoption')
  )}</th><th style="width:88px;">${escapeHtml(
    t(lang, 'sb.col.state')
  )}</th><th style="width:152px;" class="ml-sb-act-col">${escapeHtml(
    t(lang, 'sb.col.action')
  )}</th></tr></thead><tbody>${desktopRows}</tbody></table></div><div class="ml-sb-table-mobile">${mobileCards}</div>`;
}

function renderTopRowsHtml(
  items: ScoreboardMemoryRow[],
  actionBusyKey: string | null,
  lang: UiLanguage
): string {
  if (items.length === 0) {
    return `<div class="ml-sb-empty">${escapeHtml(t(lang, 'sb.emptyTop'))}</div>`;
  }

  const mkAction = (row: ScoreboardMemoryRow): string => {
    const kind = row.pinned ? 'unpin' : 'pin';
    const busyKey = buildScoreboardActionBusyKey(kind, row.id);
    const isBusy = Boolean(actionBusyKey && actionBusyKey === busyKey);
    return `<button type="button" class="ml-btn ml-btn-sm ${
      row.pinned ? 'ml-btn-ghost' : ''
    } ml-sb-act-btn" data-sb-action="${kind}" data-sb-memory-id="${escapeAttr(row.id)}"${
      isBusy ? ' disabled' : ''
    }>${escapeHtml(
      t(lang, isBusy ? 'sb.actionBusy' : row.pinned ? 'sb.action.unpin' : 'sb.action.pin')
    )}</button>`;
  };

  const desktopRows = items
    .map(
      (row) =>
        `<tr><td>${renderMemoryLinkHtml(row.id, row.title)}<div class="ml-sb-sub-id">#${escapeHtml(
          row.id
        )}</div></td><td><span class="ml-sb-scope-pill">${escapeHtml(
          row.scope || 'global'
        )}</span></td><td class="ml-sb-num">${Math.max(
          0,
          Math.round(row.injected)
        )}</td><td class="ml-sb-num">${Math.max(
          0,
          Math.round(row.expanded)
        )}</td><td class="ml-sb-num"><span class="ml-sb-adopt-good">${formatNum(
          clamp(row.adoptionRate, 0, 100),
          0
        )}%</span></td><td>${renderMemoryStateBadges(
          row,
          lang
        )}</td><td class="ml-sb-act-col">${mkAction(row)}</td></tr>`
    )
    .join('');

  const mobileCards = items
    .map(
      (row) =>
        `<article class="ml-sb-mcard"><div class="ml-sb-mcard-head"><span class="ml-sb-scope-pill">${escapeHtml(
          row.scope || 'global'
        )}</span>${renderMemoryStateBadges(row, lang)}</div><div class="ml-sb-mcard-title">${renderMemoryLinkHtml(
          row.id,
          row.title
        )}</div><div class="ml-sb-mcard-stats"><span>${escapeHtml(
          t(lang, 'sb.col.injected')
        )}: <strong>${Math.max(0, Math.round(row.injected))}</strong></span><span>${escapeHtml(
          t(lang, 'sb.col.expanded')
        )}: <strong>${Math.max(0, Math.round(row.expanded))}</strong></span><span>${escapeHtml(
          t(lang, 'sb.col.adoption')
        )}: <strong class="ml-sb-adopt-good">${formatNum(
          clamp(row.adoptionRate, 0, 100),
          0
        )}%</strong></span></div><div class="ml-sb-mcard-foot"><span></span>${mkAction(
          row
        )}</div></article>`
    )
    .join('');

  return `<div class="ml-sb-table-desktop"><table class="ml-sb-table"><thead><tr><th>${escapeHtml(
    t(lang, 'sb.col.memory')
  )}</th><th style="width:120px;">${escapeHtml(
    t(lang, 'sb.col.scope')
  )}</th><th style="width:70px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.injected')
  )}</th><th style="width:70px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.expanded')
  )}</th><th style="width:76px;" class="ml-sb-num">${escapeHtml(
    t(lang, 'sb.col.adoption')
  )}</th><th style="width:88px;">${escapeHtml(
    t(lang, 'sb.col.state')
  )}</th><th style="width:116px;" class="ml-sb-act-col">${escapeHtml(
    t(lang, 'sb.col.action')
  )}</th></tr></thead><tbody>${desktopRows}</tbody></table></div><div class="ml-sb-table-mobile">${mobileCards}</div>`;
}

/**
 * Render the complete Plan-B Engineering Audit Scoreboard Console.
 */
export function renderScoreboardAuditConsoleHtml(opts: {
  scoreboard: VaultScoreboard;
  activeTab: ScoreboardTab;
  scopeFilter: string;
  evalBusy?: boolean;
  actionBusyKey?: string | null;
  pendingInboxCount?: number;
  lang: UiLanguage;
}): string {
  const {
    scoreboard,
    activeTab,
    scopeFilter,
    evalBusy = false,
    actionBusyKey = null,
    pendingInboxCount = 0,
    lang,
  } = opts;

  const totalScore = Math.round(clamp(scoreboard.totalScore, 0, 100));
  const delta = getDeltaMeta(scoreboard.deltaFromPrevious);
  const pf = scoreboard.prefetch;
  const activeScope = scopeFilter && scopeFilter !== 'all' ? scopeFilter : 'all';

  const filterByScope = <T extends { scope: string }>(arr: T[]): T[] => {
    if (activeScope === 'all') return arr;
    return arr.filter((item) => item.scope === activeScope);
  };

  const deductions = filterByScope(scoreboard.deductions ?? []);
  const wasteTop = filterByScope(scoreboard.wasteTop ?? []);
  const aceTop = filterByScope(scoreboard.aceTop ?? []);

  const uniqueScopes: string[] = [];
  const seen = new Set<string>();
  for (const s of scoreboard.scopes ?? []) {
    const clean = s.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      uniqueScopes.push(clean);
    }
  }

  const tabs: Array<{ key: ScoreboardTab; label: string }> = [
    { key: 'deductions', label: t(lang, 'sb.tab.deductions', { count: deductions.length }) },
    { key: 'waste', label: t(lang, 'sb.tab.waste', { count: wasteTop.length }) },
    { key: 'top', label: t(lang, 'sb.tab.top', { count: aceTop.length }) },
  ];

  const tabsHtml = tabs
    .map(
      (tab) =>
        `<button type="button" class="ml-sb-tab-pill ${
          activeTab === tab.key ? 'is-active' : ''
        }" data-sb-tab="${tab.key}" aria-pressed="${
          activeTab === tab.key ? 'true' : 'false'
        }">${escapeHtml(tab.label)}</button>`
    )
    .join('');

  const scopeAllBtnHtml = `<button type="button" class="ml-sb-scope-btn ${
    activeScope === 'all' ? 'is-active' : ''
  }" data-sb-scope="all" aria-pressed="${
    activeScope === 'all' ? 'true' : 'false'
  }">${escapeHtml(t(lang, 'sb.scopeAll'))}</button>`;
  const scopesHtml =
    uniqueScopes.length > 6
      ? `${scopeAllBtnHtml}<select id="ml-sb-scope-select" class="ml-input ml-sb-scope-select" aria-label="${escapeAttr(
          t(lang, 'sb.scopeSelectLabel')
        )}"><option value="all" ${activeScope === 'all' ? 'selected' : ''}>${escapeHtml(
          t(lang, 'sb.scopeSelectAll', { count: uniqueScopes.length })
        )}</option>${uniqueScopes
          .map(
            (sc) =>
              `<option value="${escapeAttr(sc)}" ${activeScope === sc ? 'selected' : ''}>${escapeHtml(
                sc
              )}</option>`
          )
          .join('')}</select>`
      : [
          scopeAllBtnHtml,
          ...uniqueScopes.map(
            (sc) =>
              `<button type="button" class="ml-sb-scope-btn ${
                activeScope === sc ? 'is-active' : ''
              }" data-sb-scope="${escapeAttr(sc)}" aria-pressed="${
                activeScope === sc ? 'true' : 'false'
              }">${escapeHtml(sc)}</button>`
          ),
        ].join('');

  const hygieneCount = (scoreboard.deductions ?? [])
    .filter((d) => d.id === 'cleanliness-hygiene')
    .reduce((sum, d) => {
      const m = d.symptom.match(/^(\d+)/);
      return sum + (m ? Number(m[1]) : 1);
    }, 0);
  const caveats: string[] = [];
  if (!scoreboard.goldenEval?.available) {
    caveats.push(t(lang, 'sb.caveatNoEval'));
  }
  if (pendingInboxCount > 0) {
    caveats.push(t(lang, 'sb.caveatInbox', { count: pendingInboxCount }));
  }
  if (hygieneCount > 0) {
    caveats.push(t(lang, 'sb.caveatHygiene', { count: hygieneCount }));
  }
  const caveatsHtml =
    caveats.length > 0
      ? `<div class="ml-sb-caveats" role="status">${caveats
          .map((c) => `<span class="ml-sb-caveat-pill">${escapeHtml(c)}</span>`)
          .join('')}</div>`
      : '';

  const tableBodyHtml =
    activeTab === 'deductions'
      ? renderDeductionRowsHtml(deductions, actionBusyKey, lang)
      : activeTab === 'waste'
        ? renderWasteRowsHtml(wasteTop, actionBusyKey, lang)
        : renderTopRowsHtml(aceTop, actionBusyKey, lang);

  return `<section class="ml-sb-console" aria-label="${escapeAttr(
    t(lang, 'sb.ariaLabel')
  )}"><div class="ml-sb-top-grid"><div class="ml-sb-panel ml-sb-score-panel"><div class="ml-sb-eyebrow"><span>${escapeHtml(
    t(lang, 'sb.totalScoreLabel')
  )}</span><span class="ml-sb-delta ${delta.cls}" title="${escapeAttr(
    t(lang, 'sb.deltaLabel', { delta: delta.text })
  )}">${escapeHtml(delta.text)}</span></div><div class="ml-sb-score-row"><span class="ml-sb-score-val">${totalScore}</span><span class="ml-sb-score-unit">${escapeHtml(
    t(lang, 'sb.scoreUnit')
  )}</span></div><div class="ml-sb-prefetch-line">${escapeHtml(
    t(lang, 'sb.prefetchSummary', {
      days: Math.max(1, Math.round(pf?.windowDays ?? 30)),
      adoption: formatNum(clamp(pf?.adoptionRate ?? 0, 0, 100), 1),
      abstain: formatNum(clamp(pf?.abstainRate ?? 0, 0, 100), 1),
      tokens: formatNum(Math.max(0, pf?.avgTokensPerInjectedRound ?? 0), 0),
    })
  )}</div><div class="ml-sb-prefetch-meta">${escapeHtml(
    t(lang, 'sb.prefetchMeta', {
      injected: Math.max(0, Math.round(pf?.injectedItems ?? 0)),
      adopted: Math.max(0, Math.round(pf?.adoptedItems ?? 0)),
      correction: formatNum(clamp(pf?.correctionRate ?? 0, 0, 100), 1),
      rounds: Math.max(0, Math.round(pf?.totalRounds ?? 0)),
    })
  )}</div>${caveatsHtml}<div class="ml-sb-sparkline-wrap"><div class="ml-sb-sparkline-head">${escapeHtml(
    t(lang, 'sb.trendTitle')
  )}</div>${renderScoreboardSparklineSvg(
    scoreboard.trend ?? [],
    lang
  )}</div></div><div class="ml-sb-panel ml-sb-dims-panel"><div class="ml-sb-eyebrow"><span>${escapeHtml(
    t(lang, 'sb.dimensionsTitle')
  )}</span></div><div class="ml-sb-dims-list">${renderDimensionsHtml(
    scoreboard.dimensions ?? [],
    lang
  )}</div></div></div>${renderGoldenEvalStripHtml(
    scoreboard,
    evalBusy,
    lang
  )}<div class="ml-sb-table-card"><div class="ml-sb-toolbar"><div class="ml-sb-tab-group" role="tablist">${tabsHtml}</div><div class="ml-sb-scope-group">${scopesHtml}</div></div>${tableBodyHtml}</div></section>`;
}
