'use strict';

const SEVERITIES = ['info', 'warning', 'critical'];

function severityRank(sev) {
  return SEVERITIES.indexOf(sev);
}

function intOr(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function floatOr(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Rail rule thresholds. Defaults come from Step 0 sampling (2026-12-11): see the
 * ALERT_RAIL_* block in .env.example for what each one means.
 */
function loadRailConfig(env) {
  return {
    matchMaxAgeSec:        intOr(env.ALERT_RAIL_MATCH_MAX_AGE_SEC, 180),
    matchMinRate:          floatOr(env.ALERT_RAIL_MATCH_MIN_RATE, 0.80),
    lateStartGraceMin:     intOr(env.ALERT_RAIL_LATE_START_GRACE_MIN, 5),
    missedGraceMin:        intOr(env.ALERT_RAIL_MISSED_GRACE_MIN, 10),
    tripWindowMin:         intOr(env.ALERT_RAIL_TRIP_WINDOW_MIN, 60),
    missedWarn:            intOr(env.ALERT_RAIL_MISSED_WARN, 2),
    missedCrit:            intOr(env.ALERT_RAIL_MISSED_CRIT, 4),
    canceledWarn:          intOr(env.ALERT_RAIL_CANCELED_WARN, 3),
    onTimePct:             floatOr(env.ALERT_RAIL_ONTIME_PCT, 80),
    onTimeCritPct:         floatOr(env.ALERT_RAIL_ONTIME_CRIT_PCT, 60),
    onTimeMinTrains:       intOr(env.ALERT_RAIL_ONTIME_MIN_TRAINS, 5),
    onTimeOpenCycles:      intOr(env.ALERT_RAIL_ONTIME_OPEN_CYCLES, 20),
    bunchRatio:            floatOr(env.ALERT_RAIL_BUNCH_RATIO, 0.25),
    gapRatio:              floatOr(env.ALERT_RAIL_GAP_RATIO, 2.5),
    gapCritRatio:          floatOr(env.ALERT_RAIL_GAP_CRIT_RATIO, 3.0),
    headwayMinTrains:      intOr(env.ALERT_RAIL_HEADWAY_MIN_TRAINS, 3),
    headwayOpenCycles:     intOr(env.ALERT_RAIL_HEADWAY_OPEN_CYCLES, 10),
    elevatorResolveCycles: intOr(env.ALERT_RAIL_ELEVATOR_RESOLVE_CYCLES, 60),
    elevatorStationWarn:   intOr(env.ALERT_RAIL_ELEVATOR_STATION_WARN, 2),
  };
}

/**
 * Schedule-health thresholds for the system.schedule_* rules. See the ALERT_SCHEDULE_* block in
 * .env.example.
 */
function loadScheduleConfig(env) {
  return {
    noSuccessHours:   floatOr(env.ALERT_SCHEDULE_NO_SUCCESS_HOURS, 30),
    matchMinPct:      floatOr(env.ALERT_SCHEDULE_MATCH_MIN_PCT, 80),
    matchMinTrips:    intOr(env.ALERT_SCHEDULE_MATCH_MIN_TRIPS, 20),
    matchOpenCycles:  intOr(env.ALERT_SCHEDULE_MATCH_OPEN_CYCLES, 10),
    matchMissingMin:  floatOr(env.ALERT_SCHEDULE_MATCH_MISSING_MIN, 5),
    expiryWarnDays:   intOr(env.ALERT_SCHEDULE_EXPIRY_WARN_DAYS, 7),
    expiryCritDays:   intOr(env.ALERT_SCHEDULE_EXPIRY_CRIT_DAYS, 2),
  };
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
    rail:              loadRailConfig(env),
    schedule:          loadScheduleConfig(env),
  };
}

module.exports = { loadConfig, SEVERITIES, severityRank };
