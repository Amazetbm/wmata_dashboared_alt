'use strict';

const SEVERITIES = ['info', 'warning', 'critical'];

function severityRank(sev) {
  return SEVERITIES.indexOf(sev);
}

function intOr(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Parse all alert settings from an env object. Tests pass their own env.
 * @param {object} [env=process.env]
 */
function loadConfig(env = process.env) {
  const minSev = (env.ALERTS_NOTIFY_MIN_SEVERITY || 'warning').toLowerCase();
  return {
    enabled:           env.ALERTS_ENABLED === 'true',
    feedStaleSec:      intOr(env.ALERT_FEED_STALE_SEC, 180),
    retentionDays:     intOr(env.ALERT_RETENTION_DAYS, 90),
    slackWebhookUrl:   env.ALERTS_SLACK_WEBHOOK_URL || null,
    webhookUrl:        env.ALERTS_WEBHOOK_URL || null,
    notifyMinSeverity: SEVERITIES.includes(minSev) ? minSev : 'warning',
    dashboardUrl:      env.ALERTS_DASHBOARD_URL || null,
    batchWindowSec:    intOr(env.ALERTS_BATCH_WINDOW_SEC, 60),
  };
}

module.exports = { loadConfig, SEVERITIES, severityRank };
