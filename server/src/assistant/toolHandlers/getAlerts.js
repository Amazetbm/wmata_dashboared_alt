'use strict';
const Alert = require('../../models/Alert');
const { SEVERITIES, severityRank } = require('../../lib/alerts/config');
const { getEngineStatus } = require('../../lib/alerts');

const MODES = ['rail', 'bus', 'system'];
const TOOL_LIMIT = 25;

/**
 * Query alerts. Filters are assumed validated by the caller (route or tool).
 * Date range matches alerts active at any point in [from, to].
 *
 * @param {{ status?: 'open'|'resolved', mode?: string, severity?: string, from?: Date|string, to?: Date|string, page?: number, limit?: number }} f
 * @returns {Promise<{ alerts: object[], page: number, limit: number, total: number }>}
 */
async function getAlerts({ status, mode, severity, from, to, page = 1, limit = 50 } = {}) {
  const filter = {};
  if (status)   filter.status = status;
  if (mode)     filter.mode = mode;
  if (severity) filter.severity = severity;
  if (to)   filter.firstSeenAt = { $lte: new Date(to) };
  if (from) filter.$or = [{ status: 'open' }, { resolvedAt: { $gte: new Date(from) } }];

  const [alerts, total] = await Promise.all([
    Alert.find(filter).sort({ firstSeenAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Alert.countDocuments(filter),
  ]);
  return { alerts, page, limit, total };
}

/**
 * Open-alert counts by mode and severity.
 * @param {Date} [now]
 */
async function getAlertSummary(now = new Date()) {
  const rows = await Alert.aggregate([
    { $match: { status: 'open' } },
    { $group: { _id: { mode: '$mode', severity: '$severity' }, n: { $sum: 1 } } },
  ]);
  const byMode = {};
  for (const m of MODES) byMode[m] = { info: 0, warning: 0, critical: 0, total: 0 };
  let total = 0;
  let highestSeverity = null;
  for (const { _id, n } of rows) {
    const bucket = byMode[_id.mode];
    if (!bucket || !SEVERITIES.includes(_id.severity)) continue;
    bucket[_id.severity] += n;
    bucket.total += n;
    total += n;
    if (highestSeverity === null || severityRank(_id.severity) > severityRank(highestSeverity)) {
      highestSeverity = _id.severity;
    }
  }
  return { asOf: now.toISOString(), total, highestSeverity, byMode };
}

/**
 * Assistant tool handler — compact list (no details), capped at 25.
 * @param {{ status?: string, mode?: string, severity?: string }} args
 */
async function getAlertsTool({ status = 'open', mode, severity } = {}, now = new Date()) {
  if (process.env.ALERTS_ENABLED !== 'true') {
    return { enabled: false, message: 'Alerting is disabled on this server (ALERTS_ENABLED=false).' };
  }
  const st = status === 'resolved' ? 'resolved' : 'open';
  const { alerts, total } = await getAlerts({
    status: st,
    mode:     MODES.includes(mode) ? mode : undefined,
    severity: SEVERITIES.includes(severity) ? severity : undefined,
    limit: TOOL_LIMIT,
  });
  const engine = getEngineStatus();
  return {
    enabled: true,
    status: st,
    total,
    // Rules that can't run right now (and why) — no open alerts doesn't mean all clear
    notRunning: engine.suppressed.map(s => ({ rule: s.ruleId, waitingOn: s.reasons })),
    ...(engine.evaluatedAt ? {} : { engineNotYetRun: true }),
    alerts: alerts.map(a => ({
      severity: a.severity,
      mode: a.mode,
      scope: a.scope,
      title: a.title,
      message: a.message,
      since: a.firstSeenAt,
      ageMin: Math.round((now - new Date(a.firstSeenAt)) / 60000),
      ...(a.resolvedAt ? { resolvedAt: a.resolvedAt } : {}),
    })),
  };
}

module.exports = { getAlerts, getAlertSummary, getAlertsTool, MODES };
