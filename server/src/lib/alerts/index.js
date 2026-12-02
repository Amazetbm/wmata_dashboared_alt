'use strict';
const Alert       = require('../../models/Alert');
const GtfsVersion = require('../../models/GtfsVersion');
const { loadConfig }    = require('./config');
const { createEngine }  = require('./engine');
const { createNotifier } = require('./notify');
const { computeHealth } = require('./healthChecks');
const { feedHealth }    = require('./feedHealth');
const rules = require('./rules');

const config = loadConfig();

let engine = null;
function getEngine() {
  if (!engine) {
    engine = createEngine({ rules, Alert, notifier: createNotifier({ config }) });
  }
  return engine;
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
 * @param {{ now: Date, snapshotAt: Date, flags: object, data?: object }} ctx
 */
async function runAlertCycle({ now, snapshotAt, flags = {}, data = {} }) {
  if (!config.enabled) return null;
  const loaded = await scheduleLoaded(flags);
  const health = computeHealth({ feeds: feedHealth, flags, now, config, scheduleLoaded: loaded });
  return getEngine().evaluate({ now, snapshotAt, flags, data, feeds: feedHealth, health, config });
}

module.exports = { initAlerts, runAlertCycle, config };
