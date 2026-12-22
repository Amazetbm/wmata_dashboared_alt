'use strict';
const { DateTime } = require('luxon');

const TZ = 'America/New_York';
const MODE_LABEL = { rail: 'Rail', bus: 'Bus' };

/** Whole days from today (Eastern) to a YYYYMMDD date; negative once it has passed. DST-safe. */
function daysUntil(yyyymmdd, now) {
  const end = DateTime.fromFormat(yyyymmdd, 'yyyyMMdd', { zone: TZ });
  if (!end.isValid) return null;
  const today = DateTime.fromJSDate(now, { zone: TZ }).startOf('day');
  return Math.round(end.startOf('day').diff(today, 'days').days);
}

const nextDay = yyyymmdd => DateTime.fromFormat(yyyymmdd, 'yyyyMMdd', { zone: TZ }).plus({ days: 1 }).toFormat('yyyyMMdd');

/**
 * system.schedule_expiring — per mode: the active version's feed_end_date is within
 * ALERT_SCHEDULE_EXPIRY_WARN_DAYS (7) → warning, within ALERT_SCHEDULE_EXPIRY_CRIT_DAYS (2) or
 * already past → critical. Silent when a pending version takes over by the day after the end
 * date (the replacement is already queued).
 */
function createScheduleExpiringRule(config) {
  const c = config.schedule;
  return {
    id: 'system.schedule_expiring',
    openAfter: 2,
    resolveAfter: 2,
    requires: [],
    evaluate({ data, now }) {
      const modes = data?.schedule?.modes;
      if (!modes) return [];
      const findings = [];
      for (const [mode, s] of Object.entries(modes)) {
        const end = s.active?.feedEndDate;
        if (!end) continue;
        const days = daysUntil(end, now);
        if (days == null || days > c.expiryWarnDays) continue;
        if (s.pending?.feedDate && s.pending.feedDate <= nextDay(end)) continue;

        const label = MODE_LABEL[mode] ?? mode;
        const endIso = `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}`;
        findings.push({
          type: 'system.schedule_expiring',
          mode: 'system',
          scope: { kind: 'system', id: `schedule_expiry:${mode}` },
          severity: days <= c.expiryCritDays ? 'critical' : 'warning',
          title: days < 0
            ? `${label} schedule expired ${endIso}`
            : `${label} schedule expires ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`} (${endIso})`,
          message: `The active ${mode} GTFS feed (${s.active.feedVersion || s.active.feedDate}) is valid through ${endIso} `
            + 'and no replacement is loaded yet. After that, trips stop matching and schedule-based alerts go quiet.',
          details: { mode, feedEndDate: endIso, daysLeft: days, activeFeedDate: s.active.feedDate,
            warnDays: c.expiryWarnDays, critDays: c.expiryCritDays },
        });
      }
      return findings;
    },
  };
}

module.exports = { createScheduleExpiringRule, daysUntil };
