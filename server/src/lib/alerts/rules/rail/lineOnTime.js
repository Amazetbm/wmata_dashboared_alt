'use strict';
const { lineName } = require('./format');

/**
 * rail.line_on_time — per line: schedule on-time % = onTime / (early + onTime + minor + significant).
 * Trains with no prediction and inactive trips are not in the denominator. Fires below
 * ALERT_RAIL_ONTIME_PCT with at least ALERT_RAIL_ONTIME_MIN_TRAINS predicted trains, sustained
 * ALERT_RAIL_ONTIME_OPEN_CYCLES cycles (30 s each); critical below ALERT_RAIL_ONTIME_CRIT_PCT.
 */
function createLineOnTimeRule(config) {
  const c = config.rail;
  return {
    id: 'rail.line_on_time',
    openAfter: c.onTimeOpenCycles,
    resolveAfter: 6,
    requires: ['railScheduleMatchHealthy'],
    evaluate({ data }) {
      const lines = data?.rail?.scheduleAdherence?.lineSummaries;
      if (!lines) return [];
      const findings = [];
      for (const ls of lines) {
        const predicted = (ls.early ?? 0) + (ls.onTime ?? 0) + (ls.minor ?? 0) + (ls.significant ?? 0);
        if (!ls.lineCode || predicted < c.onTimeMinTrains) continue;
        const pct = (100 * (ls.onTime ?? 0)) / predicted;
        if (pct >= c.onTimePct) continue;
        const rounded = Math.round(pct);
        findings.push({
          type: 'rail.line_on_time',
          mode: 'rail',
          scope: { kind: 'line', id: ls.lineCode },
          severity: pct < c.onTimeCritPct ? 'critical' : 'warning',
          title: `${lineName(ls.lineCode)} on-time ${rounded}% (target ${c.onTimePct}%)`,
          message: `${ls.onTime ?? 0} of ${predicted} predicted trains on time; `
            + `${ls.minor ?? 0} minor and ${ls.significant ?? 0} significant delays, ${ls.early ?? 0} early.`,
          details: {
            onTimePct: rounded,
            predictedTrains: predicted,
            early: ls.early ?? 0,
            onTime: ls.onTime ?? 0,
            minor: ls.minor ?? 0,
            significant: ls.significant ?? 0,
            noPrediction: ls.noPrediction ?? 0,
          },
        });
      }
      return findings;
    },
  };
}

module.exports = { createLineOnTimeRule };
