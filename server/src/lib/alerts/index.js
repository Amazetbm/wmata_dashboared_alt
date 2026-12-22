'use strict';
const Alert       = require('../../models/Alert');
const GtfsVersion = require('../../models/GtfsVersion');
const RailTripObservation = require('../../models/RailTripObservation');
const AlertTrackerState   = require('../../models/AlertTrackerState');
const { getTripWindows, pruneTripWindowCache } = require('../gtfsStatic/schedule');
const { loadConfig }    = require('./config');
const { createEngine }  = require('./engine');
const { createNotifier } = require('./notify');
const { computeHealth, disabledChecks, CHECK_LABELS } = require('./healthChecks');
const GtfsLoadAttempt = require('../../models/GtfsLoadAttempt');
const { SUCCESS_OUTCOMES } = require('../gtfsStatic/loadAttempts');
const { createScheduleContextBuilder } = require('./scheduleContext');
const { feedHealth }    = require('./feedHealth');
const { createRailTripTracker } = require('./railTripTracker');
const { buildRailContext } = require('./railContext');
const { buildRules } = require('./rules');

const config = loadConfig();
const rules = buildRules(config);

const buildScheduleContext = createScheduleContextBuilder({
  GtfsLoadAttempt, GtfsVersion, successOutcomes: SUCCESS_OUTCOMES,
});

/** Outcome of the latest evaluation, for "which rules can't run right now" displays. */
let lastEvaluation = null;

let engine = null;
function getEngine() {
  if (!engine) {
    engine = createEngine({ rules, Alert, notifier: createNotifier({ config }) });
  }
  return engine;
}

let railTracker = null;
function getRailTracker() {
  if (!railTracker) {
    railTracker = createRailTripTracker({ Observation: RailTripObservation, TrackerState: AlertTrackerState });
  }
  return railTracker;
}

async function scheduleLoaded(flags) {
  const [rail, bus] = await Promise.all([
    flags.railSchedule ? GtfsVersion.exists({ status: 'active', mode: 'rail' }) : null,
    flags.busSchedule  ? GtfsVersion.exists({ status: 'active', mode: 'bus' })  : null,
  ]);
  return { rail: !!rail, bus: !!bus };
}

/** Seed engine state from open alerts. No-op when ALERTS_ENABLED is off. */
async function initAlerts() {
  if (!config.enabled) {
    console.log('[alerts] ALERTS_ENABLED=false — alert engine disabled');
    return;
  }
  const n = await getEngine().init();
  console.log(`[alerts] engine ready (${rules.length} rule(s), ${n} open alert(s))`);
}

/**
 * Run one evaluation after a poller cycle. No-op when ALERTS_ENABLED is off.
 *
 * data.rail holds the raw rail inputs ({ trips, scheduleAdherence, headway, elevators,
 * versionIds }); the rail context is built here so nothing is tracked while alerts are off.
 * A failure building it leaves data.rail null, which rail rules treat as "no data" and the
 * schedule-match health check treats as unhealthy.
 *
 * @param {{ now: Date, snapshotAt: Date, flags: object, data?: object }} ctx
 */
async function runAlertCycle({ now, snapshotAt, flags = {}, data = {} }) {
  if (!config.enabled) return null;

  let rail = null;
  if (data.rail) {
    try {
      rail = await buildRailContext(data.rail, now, {
        tracker: getRailTracker(), getTripWindows, pruneTripWindowCache, cfg: config.rail,
      });
    } catch (err) {
      console.error('[alerts] rail context failed:', err.message);
    }
  }

  // Schedule health for the system.schedule_* rules — independent of the match-health checks
  let schedule = null;
  try {
    schedule = await buildScheduleContext({ flags, now, scheduleMatch: data.scheduleMatch ?? {} });
  } catch (err) {
    console.error('[alerts] schedule context failed:', err.message);
  }

  const loaded = await scheduleLoaded(flags);
  const health = computeHealth({
    feeds: feedHealth, flags, now, config, scheduleLoaded: loaded,
    railScheduleMatch: rail?.scheduleAdherence ?? null,
  });
  const result = await getEngine().evaluate({
    now, snapshotAt, flags, data: { ...data, rail, schedule }, feeds: feedHealth, health, config,
    disabledChecks: disabledChecks(flags),
  });
  if (result && !result.skipped) {
    lastEvaluation = {
      at: now,
      suppressed: result.suppressedDetail ?? [],
      errors: result.errors ?? [],
    };
  }
  return result;
}

/**
 * Engine status for the Alerts panel / MCP / assistant: when rules last ran, and which rules
 * are suppressed right now (and by which health check). Rules switched off by feature flags
 * are listed separately as `disabled` — they aren't a problem.
 *
 * @returns {{ enabled: boolean, evaluatedAt: string|null,
 *             suppressed: Array<{ ruleId: string, failedChecks: string[], reasons: string[] }>,
 *             disabled: string[], errors: string[] }}
 */
function getEngineStatus() {
  const ev = lastEvaluation;
  const detail = ev?.suppressed ?? [];
  return {
    enabled: config.enabled,
    evaluatedAt: ev ? ev.at.toISOString() : null,
    suppressed: detail.filter(d => !d.disabled).map(d => ({
      ruleId: d.ruleId,
      failedChecks: d.failedChecks,
      reasons: d.failedChecks.map(c => CHECK_LABELS[c] ?? c),
    })),
    disabled: detail.filter(d => d.disabled).map(d => d.ruleId),
    errors: ev?.errors ?? [],
  };
}

/** Test hook: forget the last evaluation. */
function _resetEngineStatus() { lastEvaluation = null; }

module.exports = { initAlerts, runAlertCycle, getEngineStatus, _resetEngineStatus, config };
