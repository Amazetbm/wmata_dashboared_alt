'use strict';
const Alert       = require('../../models/Alert');
const GtfsVersion = require('../../models/GtfsVersion');
const RailTripObservation = require('../../models/RailTripObservation');
const AlertTrackerState   = require('../../models/AlertTrackerState');
const { getTripWindows, pruneTripWindowCache } = require('../gtfsStatic/schedule');
const { loadConfig }    = require('./config');
const { createEngine }  = require('./engine');
const { createNotifier } = require('./notify');
const { computeHealth } = require('./healthChecks');
const { feedHealth }    = require('./feedHealth');
const { createRailTripTracker } = require('./railTripTracker');
const { buildRailContext } = require('./railContext');
const { buildRules } = require('./rules');

const config = loadConfig();
const rules = buildRules(config);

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

  const loaded = await scheduleLoaded(flags);
  const health = computeHealth({
    feeds: feedHealth, flags, now, config, scheduleLoaded: loaded,
    railScheduleMatch: rail?.scheduleAdherence ?? null,
  });
  return getEngine().evaluate({
    now, snapshotAt, flags, data: { ...data, rail }, feeds: feedHealth, health, config,
  });
}

module.exports = { initAlerts, runAlertCycle, config };
