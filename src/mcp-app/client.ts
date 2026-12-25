/**
 * MemLoom Unified Client Facade (`src/mcp-app/client.ts`).
 *
 * Thin compatibility entrypoint re-exporting pure helpers and transport utilities
 * from the modularized `src/mcp-app/modules/` and `src/mcp-app/views/` architecture.
 */

export { boot, render } from './main.js';
export {
  DEFAULT_APP_VIEW,
  DEFAULT_INBOX_VIEW_MODE,
  HIGH_CONFIDENCE_DUPLICATE_THRESHOLD,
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
  formatLockElapsed,
  formatReviewReason,
  getDefaultInboxRecTab,
  getFocusTriageQueue,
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
  type OrganizeRunFilter,
} from './modules/helpers.js';
export {
  buildHttpRequestHeaders,
  detectTransportMode,
  getRuntimeBootstrap,
  getTransportMode,
  type MemLoomHttpBootstrap,
  type RuntimeTransportMode,
} from './modules/transport.js';
