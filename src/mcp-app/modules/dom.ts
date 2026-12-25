/**
 * DOM, Theme, i18n, Clipboard & File Reader Helpers (`src/mcp-app/modules/dom.ts`).
 */

import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { MemoryType, UiLanguage } from '../../types.js';
import { t, type I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml, renderMarkdown } from '../markdown.js';
import type { HostContextLike } from '../types.js';
import { state, uiHooks, uiRefs } from './state.js';

export function tr(key: I18nKey, vars?: Record<string, string | number>): string {
  return t(state.lang, key, vars);
}

export function trLoose(key: string, vars?: Record<string, string | number>): string {
  return t(state.lang, key as I18nKey, vars);
}

export function ht(key: I18nKey, vars?: Record<string, string | number>): string {
  return escapeHtml(t(state.lang, key, vars));
}

export function at(key: I18nKey, vars?: Record<string, string | number>): string {
  return escapeAttr(t(state.lang, key, vars));
}

export function btn(attrs: string, body: string, cls = 'ml-btn-sm'): string {
  return `<button type="button" class="ml-btn${cls ? ` ${cls}` : ''}" ${attrs}>${body}</button>`;
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return true;
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

export function toggleDocumentTheme(): void {
  const next = isDarkTheme() ? 'light' : 'dark';
  applyDocumentTheme(next);
  if (state.view === 'graph') {
    if (state.graphMode === 'cluster') {
      uiRefs.graphView?.requestFrame();
    } else {
      uiHooks.renderGraphAltStageOnly();
    }
  } else {
    uiHooks.render();
  }
}

export function renderDetailOrAll(): void {
  if (state.view === 'graph') uiHooks.renderGraphInspectorOnly();
  else uiHooks.render();
}

export function applyDocumentLanguage(lang: UiLanguage): void {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
}

export function renderMdLocalized(md: string): string {
  return renderMarkdown(md, {
    copyLabel: tr('detail.copyCode'),
    emptyLabel: tr('detail.noContent'),
  });
}

export function renderTypeDot(type: MemoryType | undefined): string {
  const safe = type ?? 'note';
  return `<span class="ml-type-dot is-${escapeAttr(safe)}" aria-hidden="true"></span>`;
}

export function applyHostContext(ctx: HostContextLike | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
  if (state.view === 'graph') {
    if (state.graphMode === 'cluster') {
      uiRefs.graphView?.requestFrame();
    } else {
      uiHooks.renderGraphAltStageOnly();
    }
  }
}

export function showToast(message: string, isError = false): void {
  const id = ++uiRefs.toastSeq;
  state.toasts = [...state.toasts.slice(-2), { id, message, isError }];
  uiHooks.renderToastsOnly();
  setTimeout(() => {
    state.toasts = state.toasts.filter((item) => item.id !== id);
    uiHooks.renderToastsOnly();
  }, isError ? 5000 : 3200);
}

export async function copyText(text: string, label?: string): Promise<void> {
  const okMsg = label ?? tr('toast.copied');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      showToast(okMsg);
      return;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(okMsg);
  } catch {
    showToast(tr('toast.copyDenied'), true);
  }
}

export function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`Failed reading ${file.name}`));
    reader.readAsText(file);
  });
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const commaIdx = dataUrl.indexOf(',');
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = () => reject(new Error(`Failed reading ${file.name}`));
    reader.readAsDataURL(file);
  });
}
